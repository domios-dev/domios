import { t } from "../i18n";
export const PROMPT_STABLE_MS = 1_500;
export const STARTUP_TIMEOUT_MS = 90_000;

export type PtyPromptView = "chat" | "terminal";

export type PtyPromptPhase =
  | "inactive"
  | "starting"
  | "startup_waiting"
  | "startup_timeout"
  | "ready"
  | "mid_session_waiting";

export type PtyTerminalStripKind =
  | "startup_asking"
  | "mid_session_asking"
  | "mid_session_ready"
  | "timeout";

export type PtyStatusBadgeKind = "starting" | "waiting" | "ready" | "failed";

export interface PtyStartupReceipt {
  atMs: number;
  providerName: string;
}

export interface PtyPromptStateInput {
  /** Capability gate: PTY transport with launch handshake & chat UI. Never a provider-id branch. */
  supportsPtyLaunchHandshake: boolean;
  /** Unique launch attempt identifier (`${ptyId}:${bindingNonce}`), null before PTY/launch exists. */
  launchKey: string | null;
  /** Authoritative provider session-start / ready evidence for this launch. */
  sessionReady: boolean;
  /** Authoritative launch failure (e.g. spawn_failed / dead / error). */
  launchFailed: boolean;
  /** True while the tab is still starting this launch. */
  launching: boolean;
  /** True when backend/provider classifier reports the PTY screen is prompt-bound. */
  promptBound: boolean;
  promptPublished?: boolean;
  /** True when the prompt carries safe structured options (A1 card); false for unknown/generic prompt (A3). */
  knownPrompt: boolean;
  /** Monotonic counter incremented whenever non-volatile PTY screen content changes. */
  screenRevision: number;
  /** Current client view mode for this tab. */
  currentView: PtyPromptView;
  /** True when the tab is sleeping/frozen. */
  frozen: boolean;
  /** Provider display name (never binary name or id). */
  providerName: string;
}

export interface PtyPromptMachineState {
  phase: PtyPromptPhase;
  launchKey: string | null;
  launchStartedAtMs: number | null;
  lastProgressAtMs: number | null;
  lastScreenRevision: number;
  promptStableSinceMs: number | null;
  promptStableRevision: number | null;
  autoSwitchedToTerminal: boolean;
  autoSwitchedToChat: boolean;
  manualOverride: PtyPromptView | null;
  /** Latched once the strip renders in terminal view; stays true until view leaves terminal so PTY never resizes. */
  terminalStripPinned: boolean;
  stripKind: PtyTerminalStripKind | null;
  showTerminalPip: boolean;
  knownPrompt: boolean;
  receipt: PtyStartupReceipt | null;
  providerName: string;
  timedOutAtMs: number | null;
}

export interface PtyPromptStepResult {
  state: PtyPromptMachineState;
  /** One-time automatic view switch requested on this transition, if any. */
  switchView: PtyPromptView | null;
  /** Next wall-clock instant (ms) at which the state machine needs a re-evaluation if no events arrive. */
  nextWakeAtMs: number | null;
}

export function createInitialPtyPromptState(): PtyPromptMachineState {
  return {
    phase: "inactive",
    launchKey: null,
    launchStartedAtMs: null,
    lastProgressAtMs: null,
    lastScreenRevision: 0,
    promptStableSinceMs: null,
    promptStableRevision: null,
    autoSwitchedToTerminal: false,
    autoSwitchedToChat: false,
    manualOverride: null,
    terminalStripPinned: false,
    stripKind: null,
    showTerminalPip: false,
    knownPrompt: false,
    receipt: null,
    providerName: "The agent",
    timedOutAtMs: null,
  };
}

/** Record an explicit owner view toggle. Cancels any future automatic view switch for this launch. */
export function recordManualViewSwitch(
  prev: PtyPromptMachineState,
  targetView: PtyPromptView,
): PtyPromptMachineState {
  const unpinStrip = targetView === "chat";
  return {
    ...prev,
    manualOverride: targetView,
    terminalStripPinned: unpinStrip ? false : prev.terminalStripPinned,
    stripKind: unpinStrip && prev.stripKind === "mid_session_ready" ? null : prev.stripKind,
  };
}

function resetForLaunch(
  input: PtyPromptStateInput,
  nowMs: number,
): PtyPromptMachineState {
  return {
    ...createInitialPtyPromptState(),
    launchKey: input.launchKey,
    launchStartedAtMs: nowMs,
    lastProgressAtMs: nowMs,
    lastScreenRevision: input.screenRevision,
    providerName: input.providerName,
  };
}

export function stepPtyPromptState(
  prev: PtyPromptMachineState,
  input: PtyPromptStateInput,
  nowMs: number,
): PtyPromptStepResult {
  if (!input.supportsPtyLaunchHandshake || input.frozen) {
    return {
      state: createInitialPtyPromptState(),
      switchView: null,
      nextWakeAtMs: null,
    };
  }

  // New launch attempt resets per-launch latches cleanly (e.g. after Retry or fresh launch).
  let state = prev.launchKey !== input.launchKey
    ? resetForLaunch(input, nowMs)
    : { ...prev, providerName: input.providerName };

  // Leaving terminal view unpins a ready strip so a future normal terminal open stays clean.
  if (input.currentView === "chat" && state.terminalStripPinned) {
    state.terminalStripPinned = false;
    if (state.stripKind === "mid_session_ready") state.stripKind = null;
  }

  // Track screen progress (non-volatile screen changes reset the 90s silence timer and 1.5s stability clock).
  const screenChanged = input.screenRevision !== state.lastScreenRevision;
  if (screenChanged) {
    state.lastScreenRevision = input.screenRevision;
    state.lastProgressAtMs = nowMs;
  }
  if (state.launchStartedAtMs === null) state.launchStartedAtMs = nowMs;
  if (state.lastProgressAtMs === null) state.lastProgressAtMs = nowMs;

  // Track how long the current screen has remained stably prompt-bound.
  if (!input.promptBound && state.promptStableSinceMs !== null) state.lastProgressAtMs = nowMs;
  if (input.promptBound) {
    if (state.promptStableSinceMs === null || state.promptStableRevision !== input.screenRevision) {
      state.promptStableSinceMs = nowMs;
      state.promptStableRevision = input.screenRevision;
    }
  } else {
    state.promptStableSinceMs = null;
    state.promptStableRevision = null;
  }
  state.knownPrompt = input.knownPrompt;

  // Authoritative launch failure (process exited / spawn_failed) retires startup monitoring.
  if (input.launchFailed && !input.sessionReady) {
    state.phase = "inactive";
    state.showTerminalPip = false;
    state.stripKind = state.terminalStripPinned && input.currentView === "terminal" ? state.stripKind : null;
    return { state, switchView: null, nextWakeAtMs: null };
  }

  const promptStableElapsed = state.promptStableSinceMs !== null
    ? Math.max(0, nowMs - state.promptStableSinceMs)
    : 0;
  const promptIsStable = input.promptBound && (input.promptPublished === true || promptStableElapsed >= PROMPT_STABLE_MS);

  // ── Ready / Post-session-start lifecycle ──
  if (input.sessionReady) {
    let switchView: PtyPromptView | null = null;
    const wasStartupFlow = state.phase === "startup_waiting"
      || state.phase === "starting"
      || state.phase === "startup_timeout";
    const timedOutBeforeReady = state.phase === "startup_timeout";

    // One-time switch back to chat when session start arrives after startup auto-terminal.
    // Never force a switch if the owner manually switched views or after a 90s timeout.
    if (
      wasStartupFlow
      && !timedOutBeforeReady
      && state.autoSwitchedToTerminal
      && !state.autoSwitchedToChat
      && state.manualOverride === null
    ) {
      state.autoSwitchedToChat = true;
      if (input.currentView === "terminal") {
        switchView = "chat";
        state.terminalStripPinned = false;
        state.stripKind = null;
      }
      state.receipt = { atMs: nowMs, providerName: input.providerName };
    }

    // Mid-session prompt check (never auto-switches).
    if (promptIsStable) {
      state.phase = "mid_session_waiting";
      state.showTerminalPip = true;
      state.stripKind = "mid_session_asking";
      if (input.currentView === "terminal") state.terminalStripPinned = true;
      return { state, switchView: null, nextWakeAtMs: null };
    }

    state.phase = "ready";
    state.showTerminalPip = false;
    state.timedOutAtMs = null;
    // If the owner is viewing the terminal and a strip was mounted, keep it mounted in place as "ready"
    // so the terminal rows are never resized under them.
    const stayingInTerminal = (switchView ?? input.currentView) === "terminal";
    if (stayingInTerminal && state.terminalStripPinned) {
      state.stripKind = "mid_session_ready";
    } else {
      state.stripKind = null;
      state.terminalStripPinned = false;
    }

    const nextWakeAtMs = input.promptBound && state.promptStableSinceMs !== null
      ? state.promptStableSinceMs + PROMPT_STABLE_MS
      : null;
    return { state, switchView, nextWakeAtMs };
  }

  // ── Pre-session-start (startup) lifecycle ──
  if (!input.launching && state.phase !== "startup_waiting" && state.phase !== "startup_timeout") {
    state.phase = "inactive";
    state.showTerminalPip = false;
    state.stripKind = null;
    state.terminalStripPinned = false;
    return { state, switchView: null, nextWakeAtMs: null };
  }

  if (state.phase === "startup_timeout" && input.promptBound) {
    state.phase = "starting";
    state.timedOutAtMs = null;
  }
  if (state.phase === "startup_timeout") {
    state.showTerminalPip = false;
    state.stripKind = "timeout";
    if (input.currentView === "terminal") state.terminalStripPinned = true;
    return { state, switchView: null, nextWakeAtMs: null };
  }

  // Check 90s timeout (no screen progress and no session start).
  const noProgressElapsed = Math.max(0, nowMs - state.lastProgressAtMs);
  if (!input.promptBound && noProgressElapsed >= STARTUP_TIMEOUT_MS) {
    state.phase = "startup_timeout";
    state.timedOutAtMs = nowMs;
    state.showTerminalPip = false;
    state.stripKind = "timeout";
    if (input.currentView === "terminal") state.terminalStripPinned = true;
    return { state, switchView: null, nextWakeAtMs: null };
  }

  const timeoutAtMs = state.lastProgressAtMs + STARTUP_TIMEOUT_MS;

  // Already in startup_waiting (e.g. multi-step prompt chain: login -> theme -> security -> trust):
  // Stay in startup_waiting until sessionReady or 90s timeout — never bounce back to chat between steps!
  if (state.phase === "startup_waiting") {
    state.showTerminalPip = true;
    state.stripKind = "startup_asking";
    if (input.currentView === "terminal") state.terminalStripPinned = true;
    return { state, switchView: null, nextWakeAtMs: input.promptBound ? null : timeoutAtMs };
  }

  // Screen has been stably prompt-bound for >= 1.5s before session start -> enter startup_waiting!
  if (promptIsStable) {
    state.phase = "startup_waiting";
    state.showTerminalPip = true;
    state.stripKind = "startup_asking";
    if (input.currentView === "terminal") state.terminalStripPinned = true;
    return { state, switchView: null, nextWakeAtMs: null };
  }

  // Still starting cleanly (no stable prompt yet).
  state.phase = "starting";
  state.showTerminalPip = false;
  if (!state.terminalStripPinned) state.stripKind = null;
  const promptWakeAtMs = input.promptBound && state.promptStableSinceMs !== null
    ? state.promptStableSinceMs + PROMPT_STABLE_MS
    : null;
  const nextWakeAtMs = promptWakeAtMs ?? timeoutAtMs;
  return { state, switchView: null, nextWakeAtMs };
}

export function ptyPromptStatusBadge(state: PtyPromptMachineState): {
  kind: PtyStatusBadgeKind;
  label: string;
} | null {
  switch (state.phase) {
    case "startup_waiting":
    case "mid_session_waiting":
      return { kind: "waiting", label: t("Waiting for you") };
    case "startup_timeout":
      return { kind: "failed", label: t("Didn't start") };
    default:
      return null;
  }
}

export function ptyTerminalStripText(
  kind: PtyTerminalStripKind,
  providerName: string,
): string {
  switch (kind) {
    case "startup_asking":
      return t("{providerName} is asking something: answer here. Chat opens when it's ready.", { providerName });
    case "mid_session_asking":
      return t("{providerName} is asking something: answer here.", { providerName });
    case "mid_session_ready":
      return t("{providerName} is ready.", { providerName });
    case "timeout":
      return t("{providerName} didn't start: no response for 90 seconds.", { providerName });
  }
}

export function ptyChatComposerDisabledPlaceholder(state: PtyPromptMachineState): string | null {
  switch (state.phase) {
    case "startup_waiting":
      return state.knownPrompt
        ? t("Answer {providerName} above to start chatting", { providerName: state.providerName })
        : t("Answer {providerName} in the terminal to start chatting", { providerName: state.providerName });
    case "mid_session_waiting":
      return t("Answer {providerName} in the terminal to continue", { providerName: state.providerName });
    case "startup_timeout":
      return t("{providerName} isn't running", { providerName: state.providerName });
    default:
      return null;
  }
}

export function formatReceiptTime(atMs: number): string {
  const date = new Date(atMs);
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function ptyStartupReceiptText(receipt: PtyStartupReceipt): string {
  return t("{providerName} started after you answered in the terminal · {receiptTime}", { providerName: receipt.providerName, receiptTime: formatReceiptTime(receipt.atMs) });
}

export function formatRunningDuration(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${seconds}s`;
}
