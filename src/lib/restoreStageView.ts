import type { BootStage, Tab } from "./types";
import { effectiveRestoreState, runtimeResponseDeadlinePending } from "./agentRuntimeState";
import { lazyFirstTurnComposerIsLive, tabActivity } from "./tabActivity";
import { activeBootFailureReason, tabLaunched, type TabFailure } from "./tabFailure";
import { tabWakeRequiresRetry } from "./wakeOnOpen";
import { t } from "../i18n";

export interface WakeRequestView {
  requested: boolean;
  pending: boolean;
  refusal: string | null;
}

export interface RestoreStageView {
  phase: "sleeping" | "restoring" | "failed" | "attention" | "ready";
  label: string;
  detail: string | null;
  hint: string | null;
  steps: Array<{ id: string; label: string; state: "pending" | "current" | "complete" | "failed" }>;
  current: number;
  /** Queued behind other starting tabs: nothing has been started for this one yet. */
  waiting?: boolean;
}

const sessionStages = new Set<BootStage>(["shell_ready", "agent_launching", "launch_written"]);
const connectingStages = new Set<BootStage>([
  "provider_ready", "preparing_role_instructions", "delivering_instructions",
  "launch_binding_unconfirmed", "launch_deadline_elapsed", "awaiting_owner_prompt",
]);
const backendStages = new Set<BootStage>(["pty_starting", "pty_spawned", "reader_ready"]);

export function restorePanelOwnsBody(tab: Partial<Tab>, wake: Partial<WakeRequestView>, view: RestoreStageView): boolean {
  if (!tab.agent_type && tab.backing?.kind !== "chat_backend") return false;
  return Boolean(tab.frozen || wake.requested) && view.phase !== "ready" && view.phase !== "attention"
    && (tab.frozen === true || tab.boot_stage !== "spawn_failed");
}

/** A launched session's failure that belongs in the Session status row, so it never takes the body from the transcript. */
export function dockedTabFailure(tab: Partial<Tab> | null | undefined, wake?: Partial<WakeRequestView>): TabFailure | null {
  if (effectiveRestoreState(tab?.agent_runtime_state)?.kind === "recovering") return null;
  const failure = tabActivity(tab).failure;
  if (failure?.recovery !== "restart" || !tabLaunched(tab)) return null;
  return restoreStageView(tab ?? {}, wake).phase === "failed" ? failure : null;
}

export function restoreActivityVisible(tab: Partial<Tab>, wake: Partial<WakeRequestView>, view: RestoreStageView, bodyPainted: boolean): boolean {
  if (view.phase === "ready") return false;
  const responseDelay = runtimeResponseDeadlinePending(tab.agent_runtime_state, activeBootFailureReason(tab));
  const startupStage = tab.boot_stage && tab.boot_stage !== "agent_ready" && tab.boot_stage !== "pty_reattached";
  return !(view.phase === "restoring" && responseDelay && bodyPainted && !startupStage
    && !tab.agent_booting && !tab.frozen && !wake.pending);
}

export function transcriptLoadingStageView(tab: Partial<Tab>): RestoreStageView {
  const view = restoreStageView(tab);
  if (view.phase !== "ready") return view.phase === "restoring" ? { ...view, label: view.waiting ? view.label : tab.frozen ? t("Restoring…") : t("Starting…") } : view;
  const current = Math.max(0, view.steps.length - 2);
  return { ...view, phase: "restoring", label: t("Connecting…"), current,
    steps: view.steps.map((step, index) => ({ ...step, state: index < current ? "complete" : index === current ? "current" : "pending" })) };
}

/** Restore stage shown in the tab header subtitle while an in-place restore or startup is active. */
export function headerRestoreStageView(
  tab: Partial<Tab>,
  wake: Partial<WakeRequestView> | undefined,
  view: RestoreStageView,
): RestoreStageView | null {
  if (view.phase === "restoring") {
    return tab.frozen || tab.slept_at_ms != null || wake?.requested ? view : transcriptLoadingStageView(tab);
  }
  return null;
}

export function restoreStageView(tab: Partial<Tab>, wake?: Partial<WakeRequestView>): RestoreStageView {
  const chat = tab.backing?.kind === "chat_backend";
  const agent = Boolean(tab.agent_type) || chat;
  const definitions = agent ? [
    { id: "backend", label: chat ? t("Starting runtime") : t("Starting terminal") },
    { id: "session", label: tab.agent_session_id || (tab.backing?.kind === "chat_backend" && tab.backing.session_id) ? t("Resuming session") : t("Opening session") },
    { id: "connection", label: t("Connecting") },
    { id: "ready", label: t("Ready") },
  ] : [{ id: "backend", label: t("Starting terminal") }, { id: "ready", label: t("Ready") }];
  const stage = tab.boot_stage;
  const runtime = tab.agent_runtime_state;
  const recoveringSilently = effectiveRestoreState(runtime)?.kind === "recovering";
  const wakeRequiresRetry = !recoveringSilently && tabWakeRequiresRetry(tab);
  const activeBootReason = activeBootFailureReason(tab);
  const deadlinePending = !recoveringSilently && stage !== "spawn_failed" && runtimeResponseDeadlinePending(runtime, activeBootReason);
  const activeStage = Boolean(stage && (backendStages.has(stage) || sessionStages.has(stage) || connectingStages.has(stage)));
  const ready = !tab.frozen && !wakeRequiresRetry && runtime?.state !== "degraded" && runtime?.state !== "loginPending" && !deadlinePending
    && (stage === "agent_ready" || lazyFirstTurnComposerIsLive(tab) || (!agent && (stage === "shell_ready" || stage === "pty_reattached"))
      || (!activeStage && !tab.agent_booting
        && (runtime?.state === "loaded" || (runtime?.state === "unloaded" && !runtime.reason?.trim()))));
  // A restored chat keeps its saved runtime state until its own start publishes "loading".
  const notStarted = chat ? !runtime || runtime.state === "loaded" || runtime.state === "unloaded" : !tab.pty_id;
  const queued = agent && !tab.frozen && !recoveringSilently && notStarted
    && stage === (chat ? "agent_launching" : "pty_starting");
  let phase: RestoreStageView["phase"] = "restoring";
  let detail: string | null = null;
  let current = 0;
  if (ready) {
    phase = "ready";
    current = definitions.length - 1;
  } else if (wakeRequiresRetry) {
    phase = "failed";
    detail = tab.boot_failure_reason || runtime?.reason || "The session could not be restored.";
  } else if (wake?.refusal) {
    phase = "failed";
    detail = wake.refusal;
  } else if (tab.frozen) {
    phase = wake?.requested ? "restoring" : "sleeping";
    current = -1;
    detail = wake?.requested ? "Wake requested" : null;
  } else if (!recoveringSilently && !deadlinePending && runtime?.state === "degraded" && (!activeStage || !tab.agent_booting)) {
    phase = "failed";
    detail = activeBootReason || runtime?.reason || "The session could not be restored.";
  } else if (runtime?.state === "loginPending" || stage === "awaiting_owner_prompt") {
    phase = "attention";
    current = agent ? 2 : 0;
    detail = tab.pending_prompt?.question || "The session needs your input.";
  } else if (stage && connectingStages.has(stage)) {
    current = agent ? 2 : 0;
    detail = stage === "launch_binding_unconfirmed" || stage === "launch_deadline_elapsed"
      ? activeBootReason || "Waiting for the session to connect" : null;
  } else if (stage && sessionStages.has(stage)) {
    current = agent && !(chat && stage === "agent_launching") ? 1 : 0;
  } else if (!activeStage && tab.session_bound) {
    current = agent ? 2 : 0;
  }
  const waiting = queued && phase === "restoring";
  return {
    phase,
    waiting,
    label: waiting ? t("Waiting to start…") : phase === "sleeping" ? t("Sleeping") : phase === "failed" ? t("Could not restore") : phase === "ready" ? t("Ready")
      : phase === "attention" ? t("Needs your input") : t("Restoring…"),
    detail,
    hint: deadlinePending ? t("Taking longer than usual; the current runtime response is still pending.")
      : phase === "restoring" ? runtime?.startupNote ?? null : null,
    current,
    steps: definitions.map((step, index) => ({ ...step,
      state: phase === "ready" || index < current ? "complete"
        : index === current ? phase === "failed" ? "failed" : "current" : "pending",
    })),
  };
}
