import { shareRecord } from "./sameJson";
import { describeError, isPendingRuntimeDeadline } from "./describeError";
import { t } from "../i18n";

export type RuntimeStoreRootRole = "data" | "config";

export interface RuntimeStoreRootMismatch {
  variable: string;
  role: RuntimeStoreRootRole;
  expected: string;
  actual: string;
  reason: string;
}

export type RuntimeRestoreState =
  | {
      kind: "recovering";
      attempt: number;
      limit: number;
      trigger?: string;
    }
  | {
      kind: "store_mismatch";
      /** All mismatched roots (data and/or config); always non-empty. */
      mismatches: RuntimeStoreRootMismatch[];
      /** Primary mismatch summary (same as mismatches[0]) for compact display. */
      variable: string;
      expected: string;
      actual: string;
      reason: string;
      /** Set when a model/provider is missing because the config root changed. */
      missingModel?: string;
    }
  | {
      kind: "gone";
      /** Proven unrecoverable: session confirmed absent from recorded store or load refused. */
      reason: string;
    }
  | {
      kind: "budget_exhausted";
      attempts: number;
      limit: number;
      reason: string;
    };

export interface RuntimeAuthAuthority {
  targetInstallationId?: string | null;
  targetAccount?: string | null;
  accountLabel?: string | null;
  organization?: string | null;
  billingMode?: "subscription" | "api" | "sso" | "unknown";
  /** Cloud or gateway used instead of the provider's own service. */
  apiProvider?: string | null;
  confirmedBillingMethod?: "subscription" | "api" | "sso" | null;
  billingConfirmationRequired?: boolean;
  /** How the sign-in is paid for while a key beside it waits for an answer. */
  signInBillingMode?: "subscription" | "api" | "sso" | null;
  cliAuth: "authenticated" | "signed_out" | "unknown";
  sdkAuth: "authorized" | "missing" | "unknown";
  entitlement: "verified" | "blocked_unverified" | "api_key_authorized" | "not_required" | "unknown";
  skipLogin: boolean;
  allowedForInference?: boolean;
  recoveryAction?: string | null;
}

/** `id` names the account signed in now, so a click can only accept the one that was shown. */
export interface RuntimeAccountChange { from: string; to: string; id: string }

const API_PROVIDER_NAMES: Record<string, string> = {
  bedrock: "Amazon Bedrock",
  vertex: "Google Vertex AI",
  foundry: "Microsoft Foundry",
  anthropicAws: "Anthropic on AWS",
  anthropicGoogleCloud: "Anthropic on Google Cloud",
  mantle: "Mantle",
  gateway: "Gateway",
};

/** How this account is paid for, in the words the person knows. */
export function runtimeAccountMode(authority: RuntimeAuthAuthority | null | undefined): string | null {
  if (authority?.apiProvider) return API_PROVIDER_NAMES[authority.apiProvider] ?? t("Gateway");
  if (authority?.billingMode === "subscription") return t("Subscription");
  if (authority?.billingMode === "api") return t("API key");
  if (authority?.billingMode === "sso") return t("Organization sign-in");
  return null;
}

/** The sign-in on this computer now belongs to another account than this conversation used. */
export function runtimeAccountChange(state: AgentRuntimeState | null | undefined): RuntimeAccountChange | null {
  return state?.accountInUse?.change ?? null;
}

export function runtimeAuthBlockedAfterSignIn(state: AgentRuntimeState | null | undefined): boolean {
  if (runtimeAccountChange(state)) return true;
  const authority = state?.authAuthority;
  if (!authority?.skipLogin || authority.allowedForInference === true) return false;
  // Without an explicit block the host checks the account again on the next message.
  return Boolean(authority.billingConfirmationRequired || authority.entitlement === "blocked_unverified");
}

/** What this computer uses now, when the person chose another way to pay. */
export function runtimeBillingChanged(authority: RuntimeAuthAuthority): "subscription" | "api" | "sso" | null {
  const now = authority.apiProvider ? "api" : authority.billingMode;
  const chosen = authority.confirmedBillingMethod;
  return chosen && now && now !== "unknown" && now !== chosen ? now : null;
}

export interface RuntimeAuthBlockedSummary {
  title: string;
  detail: string;
  composerReason: string;
}

export function runtimeAuthBlockedSummary(
  state: AgentRuntimeState | null | undefined,
  options?: { isConcierge?: boolean; providerName?: string | null },
): RuntimeAuthBlockedSummary | null {
  if (!runtimeAuthBlockedAfterSignIn(state)) return null;
  const change = runtimeAccountChange(state);
  if (change) {
    return {
      title: t("This tab used {from}", { from: change.from }),
      detail: t("You're now signed in with {to}. Continue with it, or sign in with the first account again in your terminal.", { to: change.to }),
      composerReason: t("Choose which account to continue with."),
    };
  }
  const authority = state!.authAuthority!;
  if (authority.billingConfirmationRequired) {
    const signIn = (authority.signInBillingMode ?? "subscription") === "subscription" ? t("subscription") : t("sign-in");
    return {
      title: t("Use your {signIn} or your API key?", { signIn }),
      detail: t("Both are set up on this computer. An API key is paid for separately. Domios remembers your choice."),
      composerReason: t("Confirm how to pay before sending."),
    };
  }
  const changedTo = runtimeBillingChanged(authority);
  if (changedTo) {
    const chosen = runtimeAccountMode({ ...authority, apiProvider: null, billingMode: authority.confirmedBillingMethod! });
    const now = runtimeAccountMode(authority);
    return {
      title: t("You chose {chosen}, but this computer now uses {now}", { chosen: chosen ?? "", now: now ?? "" }),
      detail: changedTo === "subscription"
        ? t("Continue with {now}, or set up {chosen} again in your terminal.", { now: now ?? "", chosen: chosen ?? "" })
        : t("{now} is paid for separately. Continue with {now}, or set up {chosen} again in your terminal.", { now: now ?? "", chosen: chosen ?? "" }),
      composerReason: t("Confirm the billing change before sending."),
    };
  }
  if (options?.isConcierge && authority.billingMode === "subscription") {
    const rawProvider = (options.providerName ?? state!.loginProviderName ?? state!.agentName)?.trim() ?? "";
    const provider = rawProvider && rawProvider.toLowerCase() !== "the agent" ? rawProvider : "";
    return {
      title: provider
        ? t("This concierge can't answer with your personal {provider} subscription", { provider })
        : t("This concierge can't answer with your personal subscription"),
      detail: t("Choose an API key or another agent for it."),
      composerReason: t("Sending is paused until this concierge uses another account or agent."),
    };
  }
  return {
    title: t("This account can't be used in this tab"),
    detail: t("You're signed in, but this account isn't available here. Choose another one in Account settings."),
    composerReason: t("Account settings needed before sending."),
  };
}

export interface AgentRuntimeState {
  /** Set while Domios restarts this dead runtime by itself. */
  autoRestart?: { attempt: number; limit: number };
  /** Single authoritative restore state per tab; cleared when state === "loaded". */
  restoreState?: RuntimeRestoreState | null;
  /** The agent is loading a chat big enough to take minutes. */
  openingLarge?: boolean;
  /** Mirrors restoreState.mismatches[0] when restoreState.kind === "store_mismatch". */
  storeMismatch?: RuntimeStoreRootMismatch | null;
  agentName?: string;
  iconSvg?: string;
  binaryVersion?: string;
  backgroundProcesses?: import("./backgroundProcesses").BackgroundProcessSnapshot;
  controls?: import("@codeterm/plugin-sdk").RuntimeSettings;
  authentication?: import("@codeterm/plugin-sdk").RuntimeAuthentication;
  /** What a runtime that has not started yet is waiting for, such as a download. */
  startupNote?: string | null;
  notice?: string | null;
  accessFailure?: string | null;
  requiredSecrets?: string[];
  /** Declared sign-in methods that take an API key, which the host stores and injects. */
  apiKeyMethods?: string[];
  loginBinding?: {
    installationId?: string;
    tabId?: string;
    providerId?: string;
    account?: string;
    sessionId?: string;
    nonce: string;
    epoch: number;
  };
  loginIdentity?: { instance: string; revision: number; loginId: string | null; binding: NonNullable<AgentRuntimeState["loginBinding"]> };
  auth?: "signedIn"|"signedOut"|"unknown";
  authAuthority?: RuntimeAuthAuthority | null;
  /** Set when the account signed in now is not the one this conversation uses. */
  accountInUse?: { change?: RuntimeAccountChange | null } | null;
  loginCodeInput?: boolean;
  codeSubmission?: {
    status: "submitted" | "accepted" | "completed" | "uncertain" | "failed";
    loginId: string;
    reason?: string;
  } | null;
  preferredLoginMethod?:{method?:string;methodId?:string;choice?:string;apiKey:boolean};
  loginChoices?: { id: string; label: string }[];
  loginMethods?: ("browser"|"device"|"apiKey")[];
  loginProviderName?: string;
  loginTerminal?: boolean;
  startId?: string | null;
  login?: {status:"pending"|"completed"|"failed"|"canceled";loginId?:string;method?:string;choice?:string;url?:string;userCode?:string;instructions?:string;codeInput?:boolean; expiresAtMs?:number|null;error?:string}|null;
  state: "loading" | "loginPending" | "loaded" | "unloaded" | "degraded";
  epoch: number;
  reason?: string | null;
  failureCode?: import("@codeterm/plugin-sdk").RuntimeFailureCode;
  unavailableModels?: string[];
  compaction?: { started_at: number; generation: number } | null;
  active_turn_started_at_ms?: number | null;
  active_turn_flow_id?: string | null;
  last_turn_duration_ms?: number | null;
  history?: RuntimeHistoryState;
  historyPages?: number;
  historyError?: string;
  sessionCapabilities?: { compact?: boolean; compactCommand?: string; fork?: boolean; assistantCursorFork?: boolean; list?: boolean; close?: boolean };
  pendingPromptDetail?: {
    requestId?: string;
    fileDiffs?: readonly import("@codeterm/chat-core").FileDiff[];
    elicitation?: import("./types").PromptElicitation;
  } | null;
}

export function withoutLiveBackgroundProcesses<T extends { agent_runtime_state?: AgentRuntimeState | null }>(tab: T): T {
  if (!tab.agent_runtime_state?.backgroundProcesses && !tab.agent_runtime_state?.compaction) return tab;
  const state = { ...tab.agent_runtime_state };
  delete state.backgroundProcesses;
  delete state.compaction;
  return { ...tab, agent_runtime_state: state };
}

export type RuntimeHistoryState = "loading" | "complete" | "failed";

/** Single typed restore state for a runtime; falls back to legacy autoRestart / storeMismatch fields. */
export function effectiveRestoreState(state: AgentRuntimeState | null | undefined): RuntimeRestoreState | null {
  if (!state || state.state === "loaded" || (state.state === "unloaded" && !state.reason?.trim())) return null;
  if (state.restoreState) return state.restoreState;
  if (state.autoRestart) {
    return { kind: "recovering", attempt: state.autoRestart.attempt, limit: state.autoRestart.limit };
  }
  if (state.storeMismatch) {
    return { kind: "store_mismatch", mismatches: [state.storeMismatch], ...state.storeMismatch };
  }
  return null;
}

export function formatStoreMismatchDetails(restore: Extract<RuntimeRestoreState, { kind: "store_mismatch" }>): string {
  const roots = restore.mismatches.length > 0 ? restore.mismatches : [{
    variable: restore.variable,
    role: "data" as const,
    expected: restore.expected,
    actual: restore.actual,
    reason: restore.reason,
  }];
  const lines = roots.map((entry) =>
    entry.reason
      ? t("{variable} ({role}): expected {expected}, actual {actual} — {reason}", {
        variable: entry.variable, role: entry.role, expected: entry.expected, actual: entry.actual, reason: entry.reason,
      })
      : t("{variable} ({role}): expected {expected}, actual {actual}", {
        variable: entry.variable, role: entry.role, expected: entry.expected, actual: entry.actual,
      }),
  );
  if (restore.missingModel) lines.unshift(`Missing model: ${restore.missingModel}`);
  return lines.join("\n");
}

/** The harness can no longer load this tab's conversation, so only a new one can continue; one notice owns it. */
export function runtimeSessionUnavailable(state: AgentRuntimeState | null | undefined): boolean {
  const restore = effectiveRestoreState(state);
  if (restore) return restore.kind === "gone";
  return state?.state === "degraded" && (state.failureCode === "session_load_refused" || state.failureCode === "thread_not_found");
}

export function runtimeResponseDeadlinePending(
  state: AgentRuntimeState | null | undefined,
  bootFailureReason?: string | null,
): boolean {
  if (state?.state === "loaded" && state.history !== "failed") return false;
  if (state?.failureCode !== undefined && (state.state === "degraded" || state.state === "unloaded" || state.state === "loading")) {
    return state.failureCode === "deadline";
  }
  return isPendingRuntimeDeadline(bootFailureReason)
    || ((state?.state === "degraded" || state?.state === "loading") && isPendingRuntimeDeadline(state.reason))
    || (state?.state === "loaded" && state.history === "failed" && isPendingRuntimeDeadline(state.historyError));
}

/** True when a history replay just finished, so the attached transcript must re-read its snapshot. */
export function runtimeHistorySettled(
  previous: RuntimeHistoryState | undefined,
  next: RuntimeHistoryState | undefined,
): boolean {
  return previous === "loading" && (next === "complete" || next === "failed");
}

export interface AgentRuntimeStateEvent {
  questions?: import("./agentRuntimeQuestions").AgentRuntimeQuestion[];
  tab_id: string;
  session_binding_nonce: string | null;
  state: AgentRuntimeState;
}

export interface RuntimeAuthority {
  tabId: string;
  nonce: string | null;
}

export function runtimeStateFromSnapshot(
  current: AgentRuntimeState | null,
  next: AgentRuntimeState | null | undefined,
): AgentRuntimeState | null {
  if (!next) return current?.state === "loaded" && current.history === "complete" ? current : null;
  if (current && next.epoch < current.epoch) return current;
  if (current && current.epoch === next.epoch) {
    if (current.notice && next.notice === undefined) next = { ...next, notice: current.notice };
    if (current.authAuthority !== undefined && next.authAuthority === undefined) {
      next = { ...next, authAuthority: current.authAuthority };
    }
    if (current.history === "complete" && next.history !== "complete") {
      next = { ...next, history: current.history, historyPages: current.historyPages, historyError: undefined };
    }
  }
  if (next.state === "loaded" || next.state === "loginPending" || (next.state === "unloaded" && !next.reason?.trim())) {
    const clean = { ...next };
    delete clean.reason;
    delete clean.restoreState;
    delete clean.storeMismatch;
    return clean;
  }
  if (next.state === "loading") return { ...next, reason: next.reason ?? current?.reason };
  return { ...next, reason: next.reason?.trim() || "Agent runtime unavailable" };
}

/** Keeps the identity of every field that did not change, and of the whole state when none did. */
export function shareRuntimeState(previous: AgentRuntimeState | null, next: AgentRuntimeState | null): AgentRuntimeState | null {
  if (!previous || !next) return next;
  return shareRecord(previous as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>) as unknown as AgentRuntimeState;
}

export type RuntimePromptDetail = NonNullable<AgentRuntimeState["pendingPromptDetail"]>;

/** The detail of exactly the open prompt: kept while that prompt waits, gone with it. */
export function promptDetailFor(
  requestId: string | null, latest: RuntimePromptDetail | null | undefined, held: RuntimePromptDetail | null,
): RuntimePromptDetail | null {
  if (!requestId) return null;
  if (latest && (!latest.requestId || latest.requestId === requestId)) return latest;
  return held?.requestId === requestId ? held : null;
}

export function runtimeStateFromEvent(
  current: AgentRuntimeState | null,
  authority: RuntimeAuthority,
  event: AgentRuntimeStateEvent,
): AgentRuntimeState | null {
  if (event.tab_id !== authority.tabId || event.session_binding_nonce !== authority.nonce) return current;
  return runtimeStateFromSnapshot(current, event.state);
}

export function beginRuntimeRetry(current: AgentRuntimeState | null): AgentRuntimeState | null {
  if (current?.state === "loaded" && current.history === "failed") return { ...current, history:"loading", historyError:undefined };
  if (!current || current.state === "loading" || current.state === "loaded") return current;
  return { ...current, state: "loading" };
}

export function runtimeRetryFailed(current: AgentRuntimeState | null, reason: string): AgentRuntimeState | null {
  if (current?.state === "loaded" && current.history === "loading") return { ...current, history:"failed", historyError:reason };
  if (!current || current.state !== "loading") return current;
  return { ...current, state: "degraded", reason: reason.trim() || current.reason || "Agent runtime unavailable" };
}

export function runtimeStatusPresentation(state: AgentRuntimeState | null, startupOwned = false) {
  if (effectiveRestoreState(state) !== null || runtimeSessionUnavailable(state)) return null;
  if (state?.state === "loginPending") return { kind: "login_required" as const, severity: "action_needed" as const,
    label: t("Sign-in required"), reason: t("Sign in to continue."), details: null, canRetry: true };
  if (runtimeResponseDeadlinePending(state)) {
    if (startupOwned) return null;
    return { kind: "deadline" as const, severity: "transient" as const, label: t("The agent is taking longer than usual"),
      reason: t("It is still working."),
      details: state?.reason?.trim() || state?.historyError?.trim() || null, canRetry: false };
  }
  if (state?.state === "loaded" && state.history === "failed") {
    const details = state.historyError?.trim() || `History page ${(state.historyPages ?? 0)+1} could not be loaded`;
    return { kind: "history_incomplete" as const, severity:"action_needed" as const, label:t("Chat history incomplete"),
      reason:describeError(details,{operation:"loading older messages"}).title, details, canRetry:true };
  }
  if (!state || state.state === "loaded" || (state.state === "unloaded" && !state.reason?.trim())) return null;
  if (startupOwned && state.state === "loading") return null;
  const loading = state.state === "loading";
  return {
    kind: loading ? "loading" as const : "unavailable" as const,
    severity: loading ? "transient" as const : "action_needed" as const,
    label: loading ? t("Recovering agent runtime") : t("Agent runtime unavailable"),
    reason: loading ? t("Loading the agent runtime.")
      : describeError(state.reason, { operation: "connecting to the agent runtime" }).title,
    details: state.reason?.trim() ? state.reason : null,
    canRetry: !loading,
  };
}

export interface AgentRuntimeView {
  state: AgentRuntimeState | null;
  questions: import("./agentRuntimeQuestions").AgentRuntimeQuestion[];
}

export function runtimeViewFromEvent(
  current: AgentRuntimeView, authority: RuntimeAuthority, event: AgentRuntimeStateEvent,
): AgentRuntimeView {
  // A question event carries only the core runtime state; what it never reports stays as it was.
  const core = event.questions && current.state?.epoch === event.state.epoch
    ? { ...event, state: { ...current.state, reason: undefined, failureCode: undefined, restoreState: undefined,
      storeMismatch: undefined, notice: undefined, accessFailure: undefined, unavailableModels: undefined, ...event.state } }
    : event;
  const state = runtimeStateFromEvent(current.state, authority, core);
  if (state === current.state) return current;
  return { ...current, state, questions: event.questions ?? current.questions };
}
