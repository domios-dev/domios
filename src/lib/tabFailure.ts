import { effectiveRestoreState, type AgentRuntimeState } from "./agentRuntimeState";
import type { ErrorDescription } from "./describeError";
import type { BootStage, Tab, TabStatus } from "./types";
import { getLocale, msg, t } from "../i18n";

export type TabFailureKind = "ended" | "launch_failed" | "session_unavailable" | "runtime_needs_recovery" | "runtime_stopped" | "agent_error";
export type TabRecovery = "restart" | "start_new_session" | null;

export interface TabFailure {
  kind: TabFailureKind;
  label: string;
  recovery: TabRecovery;
}

export interface TabFailureFacts {
  status?: TabStatus | null;
  bootStage?: BootStage | null;
  runtime?: AgentRuntimeState | null;
  /** A session was bound or the launch reached ready, so a later failure is not a launch failure. */
  launched: boolean;
  /** A chat runtime has no thread to resume before its first session, so only a new session can recover it. */
  chatBacked?: boolean;
  /** Whether the selected provider declares managed runtime recovery; undefined means unknown. */
  runtimeDeclared?: boolean;
}

type TabSessionFacts = Pick<Partial<Tab>, "session_bound" | "agent_session_id" | "backing" | "boot_stage">;

export function tabSessionBound(tab: TabSessionFacts | null | undefined): boolean {
  return tab?.session_bound === true || Boolean(tab?.agent_session_id?.trim())
    || (tab?.backing?.kind === "chat_backend" && Boolean(tab.backing.session_id?.trim()));
}

const REASON_CARRYING_BOOT_STAGES = new Set<BootStage>([
  "spawn_failed",
  "launch_deadline_elapsed",
  "launch_binding_unconfirmed",
]);

/** Only a failing or provisional boot stage carries a live boot failure reason. */
export function activeBootFailureReason(
  tab: Pick<Partial<Tab>, "boot_stage" | "boot_failure_reason"> | null | undefined,
): string | null {
  const reason = tab?.boot_failure_reason;
  if (!reason?.trim()) return null;
  return tab?.boot_stage && REASON_CARRYING_BOOT_STAGES.has(tab.boot_stage) ? reason : null;
}

export function tabLaunched(tab: TabSessionFacts | null | undefined): boolean {
  return tabSessionBound(tab) || tab?.boot_stage === "agent_ready";
}

// One constant per state: activity selectors compare by identity, so a fresh object would rerender forever.
const ENDED: TabFailure = { kind: "ended", label: msg("Ended"), recovery: null };
const LAUNCH_FAILED: TabFailure = { kind: "launch_failed", label: msg("Launch failed"), recovery: "restart" };
const START_UNBOUND: TabFailure = { ...LAUNCH_FAILED, recovery: "start_new_session" };
const SESSION_UNAVAILABLE: TabFailure = { kind: "session_unavailable", label: msg("Session unavailable"), recovery: "start_new_session" };
const STORE_MISMATCH: TabFailure = { kind: "runtime_needs_recovery", label: msg("Store mismatch"), recovery: "restart" };
const RECOVERY_EXHAUSTED: TabFailure = { kind: "runtime_needs_recovery", label: msg("Recovery failed"), recovery: "restart" };
const RUNTIME_NEEDS_RECOVERY: TabFailure = { kind: "runtime_needs_recovery", label: msg("Runtime needs recovery"), recovery: "restart" };
const RUNTIME_STOPPED: TabFailure = { kind: "runtime_stopped", label: msg("Runtime stopped"), recovery: "restart" };
const LEGACY_CHAT_ERROR: TabFailure = { kind: "agent_error", label: msg("Agent error"), recovery: null };
const LEGACY_CHAT_LAUNCH: TabFailure = { kind: "launch_failed", label: msg("Launch failed"), recovery: null };
const AGENT_ERROR: TabFailure = { kind: "agent_error", label: msg("Agent error"), recovery: "restart" };

let cachedLocale = "";
let localizedFailureCache = new WeakMap<TabFailure, TabFailure>();

function localizedFailure(base: TabFailure): TabFailure {
  const locale = getLocale();
  if (locale === "en") return base;
  if (locale !== cachedLocale) {
    cachedLocale = locale;
    localizedFailureCache = new WeakMap();
  }
  let entry = localizedFailureCache.get(base);
  if (!entry) {
    entry = { ...base, label: t(base.label) };
    localizedFailureCache.set(base, entry);
  }
  return entry;
}

/** The one mapping from a failed tab's facts to its name and recovery; the failure code decides, never a reason's wording. */
export function tabFailure({ status, bootStage, runtime, launched, chatBacked, runtimeDeclared }: TabFailureFacts): TabFailure {
  if (status === "Dead") return localizedFailure(ENDED);
  if (chatBacked && (runtimeDeclared === false || (runtimeDeclared === undefined && !runtime))) return localizedFailure(launched ? LEGACY_CHAT_ERROR : LEGACY_CHAT_LAUNCH);
  const restore = effectiveRestoreState(runtime);
  if (restore?.kind === "store_mismatch") return localizedFailure(STORE_MISMATCH);
  if (restore?.kind === "budget_exhausted") return localizedFailure(RECOVERY_EXHAUSTED);
  if (restore?.kind === "gone") return localizedFailure(SESSION_UNAVAILABLE);
  if (runtime?.state === "degraded" && (runtime.failureCode === "session_load_refused" || runtime.failureCode === "thread_not_found")) return localizedFailure(SESSION_UNAVAILABLE);
  if (runtime?.state === "degraded" && runtime.failureCode === "runtime_start_unbound") return localizedFailure(START_UNBOUND);
  if (!launched) return localizedFailure(chatBacked ? START_UNBOUND : LAUNCH_FAILED);
  // A failed relaunch of a bound session is still that session's runtime failing, not a launch that never happened.
  if (runtime?.state === "degraded") return localizedFailure(RUNTIME_NEEDS_RECOVERY);
  if (runtime?.state === "unloaded") return localizedFailure(RUNTIME_STOPPED);
  return localizedFailure(bootStage === "spawn_failed" ? LAUNCH_FAILED : AGENT_ERROR);
}

const RUNTIME_CAUSES: Partial<Record<TabFailureKind, string>> = {
  runtime_needs_recovery: msg("The agent runtime stopped responding. Restart it to continue this conversation."),
  runtime_stopped: msg("The agent runtime is not running. Restart it to continue this conversation."),
};

/** A live runtime failure reads by its state; launch and session failures keep their own specific description. */
export function tabFailureDescription(failed: TabFailure | undefined, reason: string | null | undefined): ErrorDescription | null {
  const cause = failed && RUNTIME_CAUSES[failed.kind];
  return cause ? { title: failed.label, cause: t(cause), actions: [], raw: reason?.trim() ?? "" } : null;
}
