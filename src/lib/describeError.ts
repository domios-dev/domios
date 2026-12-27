import { parseAccountRefusal } from "./accountRefusal";
import { formatTime } from "./formatters";
import { parseProviderNotInstalled } from "./providerNotInstalled";
import { t, msg } from "../i18n";

export type ErrorAction = "choose-folder" | "retry" | "sign-in" | "check-access" | "choose-smaller-file" | "check-executable" | "start-new-conversation" | "open-terminal";
export interface ErrorDescription {
  title: string;
  cause: string;
  actions: ErrorAction[];
  raw: string;
  pending?: boolean;
  retryAfterSeconds?: number;
  genericFallback?: true;
}
export interface ErrorContext { operation?: string; cwd?: string | null; providerName?: string }

const AUTHORED_CAUSE = "authored_cause";

/** Marks a cause Domios wrote for the owner, so every error surface shows it as written; it travels as plain text through string-typed error channels. */
export function authoredCause(message: string, raw?: string): string {
  return JSON.stringify(raw ? { code: AUTHORED_CAUSE, message, raw } : { code: AUTHORED_CAUSE, message });
}

export function isAuthoredCause(input: unknown): boolean {
  return unpack(input).code === AUTHORED_CAUSE;
}

export const MISSING_CONVERSATION_TITLE = msg("The agent no longer has this conversation, so it can't continue.");

export function isMissingRuntimeConversation(input: unknown): boolean {
  const {raw, code} = unpack(input);
  // Transport errors prefix the daemon's message with the route and status, e.g. "... HTTP 409: ConversationMissing: ...".
  return code === "conversationMissing" || /(?:^|:\s)ConversationMissing:/.test(raw);
}

export function isSessionStoreUnavailable(input: unknown): boolean {
  const { raw, code } = unpack(input);
  return code === "session_store_unavailable" || code === "sessionStoreUnavailable" || /(?:^|:\s)Session store unavailable \(/.test(raw);
}

interface NeighborWakeRefusal {
  title: string;
  cause: string;
  section: "permissions" | "concierge" | null;
  primaryLabel: string;
  primaryAriaLabel: string;
  pending?: boolean;
}

export function describeNeighborWakeRefusal(input: unknown): NeighborWakeRefusal | null {
  const { raw, code } = unpack(input);
  const matches = (token: string) => code === token || new RegExp(`(?:^|:\\s)${token}:`).test(raw);
  if (matches("neighbor_restore_grant_required")) {
    return {
      title: t("Waiting for neighbor permissions"),
      cause: t("This concierge waits for its neighbor's permission before it can start."),
      section: "permissions",
      primaryLabel: t("Review access"),
      primaryAriaLabel: t("Review concierge access"),
    };
  }
  if (matches("receiver_status_unknown") || matches("receiver_revision_stale")) {
    return {
      title: t("Waiting for Neighbors status"),
      cause: t("This concierge will resume on its own as soon as Neighbors finishes loading."),
      section: null,
      primaryLabel: t("Open Neighbors"),
      primaryAriaLabel: t("Open Neighbors"),
      pending: true,
    };
  }
  if (matches("receiving_elsewhere") || matches("receiver_elsewhere") || matches("not_receiver")) {
    return {
      title: t("Receiving on another machine"),
      cause: t("This friend's concierge is assigned to another machine. Switch receiving to this machine in Neighbors to run it here."),
      section: "concierge",
      primaryLabel: t("Open Neighbors"),
      primaryAriaLabel: t("Open Neighbors"),
    };
  }
  if (matches("receiver_not_chosen")) {
    return {
      title: t("No machine is receiving this friend"),
      cause: t("Choose this machine to receive this friend in Neighbors before starting the concierge."),
      section: "concierge",
      primaryLabel: t("Open Neighbors"),
      primaryAriaLabel: t("Open Neighbors"),
    };
  }
  if (matches("neighbors_disabled")) {
    return {
      title: t("Neighbors is turned off"),
      cause: t("Turn Neighbors back on in settings to resume this concierge."),
      section: null,
      primaryLabel: t("Open Neighbors"),
      primaryAriaLabel: t("Open Neighbors"),
    };
  }
  if (matches("friends_locked")) {
    return {
      title: t("Neighbors channel is unavailable"),
      cause: t("Check your Neighbors plan to resume this concierge."),
      section: null,
      primaryLabel: t("Open Neighbors"),
      primaryAriaLabel: t("Open Neighbors"),
    };
  }
  if (matches("session_revoked")) {
    return {
      title: t("Signed out of Domios"),
      cause: t("Sign in to your Domios account, then try again to resume this concierge."),
      section: null,
      primaryLabel: t("Open Neighbors"),
      primaryAriaLabel: t("Open Neighbors"),
    };
  }
  return null;
}

/** The daemon's words for a start without Node.js, see `missing_host_runtime_diagnostic`. */
const NODE_NOT_DOWNLOADED = /(?:^|: )([^:]+) needs Node\.js, and Domios could not download its own copy\./;
/** A downloaded copy that did not start, see `blocked_host_runtime_diagnostic`. */
const NODE_BLOCKED = /(?:^|: )([^:]+) needs Node\.js, and the copy Domios downloaded did not start\./;
const KNOWN_OPERATIONS: Record<string, string> = {
  "adding a Team member": msg("Could not add a Team member."),
  "answering the agent": msg("Could not answer the agent."),
  "backing up saved sign-in": msg("Could not back up saved sign-in."),
  "changing the agent model": msg("Could not change the agent model."),
  "changing the recipient": msg("Could not change the recipient."),
  "choosing a workspace account": msg("Could not choose a workspace account."),
  "choosing a workspace folder": msg("Could not choose a workspace folder."),
  "connecting Telegram": msg("Could not connect Telegram."),
  "connecting to the agent runtime": msg("Could not connect to the agent runtime."),
  "compacting this conversation": msg("Could not compact this conversation."),
  "creating the project map": msg("Could not create the project map."),
  "exporting this Blueprint": msg("Could not export this Blueprint."),
  "inspecting this media": msg("Could not inspect this media."),
  "installing this provider": msg("Could not install this provider."),
  "loading agent providers": msg("Could not load agent providers."),
  "loading logs": msg("Could not load logs."),
  "loading older messages": msg("Could not load older messages."),
  "loading plan settings": msg("Could not load plan settings."),
  "loading plugins": msg("Could not load plugins."),
  "loading task details": msg("Could not load task details."),
  "loading this plan": msg("Could not load this plan."),
  "looking up this surface": msg("Could not look up this surface."),
  "managing plugins": msg("Could not manage plugins."),
  "opening the plugin interface": msg("Could not open the plugin interface."),
  "opening this file": msg("Could not open this file."),
  "opening this surface": msg("Could not open this surface."),
  "previewing this file": msg("Could not preview this file."),
  "putting this tab to sleep": msg("Could not put this tab to sleep."),
  "reading the agent conversation": msg("Could not read the agent conversation."),
  "reading the agent log": msg("Could not read the agent log."),
  "reading the remote task": msg("Could not read the remote task."),
  "reading this change": msg("Could not read this change."),
  "reading this document": msg("Could not read this document."),
  "recording this voice note": msg("Could not record this voice note."),
  "refreshing agent capabilities": msg("Could not refresh agent capabilities."),
  "reloading the interface": msg("Could not reload the interface."),
  "restoring this session": msg("Could not restore this session."),
  "resuming this session": msg("Could not resume this session."),
  "running the remote task": msg("Could not run the remote task."),
  "sending the sign-in code": msg("Could not send the sign-in code."),
  "sending this message": msg("Could not send this message."),
  "setting up the General agent": msg("Could not set up the General agent."),
  "setting up voice recording": msg("Could not set up voice recording."),
  "signing in": msg("Could not sign in."),
  "starting a new session": msg("Could not start a new session."),
  "starting the installer": msg("Could not start the installer."),
  "starting this plan": msg("Could not start this plan."),
  "starting this shell": msg("Could not start this shell."),
  "starting this tab": msg("Could not start this tab."),
  "switching accounts": msg("Could not switch accounts."),
  "switching providers": msg("Could not switch providers."),
  "switching the memory embedder": msg("Could not switch the memory embedder."),
  "updating account sign-in": msg("Could not update account sign-in."),
  "updating components": msg("Could not update components."),
  "updating the composer context": msg("Could not update the composer context."),
  "updating this job": msg("Could not update this job."),
  "updating this plan": msg("Could not update this plan."),
  "updating this setting": msg("Could not update this setting."),
  "updating this tab": msg("Could not update this tab."),
  "updating this Team": msg("Could not update this Team."),
  "using web gate": msg("Could not use web gate."),
  "closing this workspace": msg("Could not close this workspace."),
  "managing your plan": msg("Could not manage your plan."),
};

function operationFailureTitle(operation?: string): string {
  const known = operation && Object.prototype.hasOwnProperty.call(KNOWN_OPERATIONS, operation) ? KNOWN_OPERATIONS[operation] : undefined;
  return known ? t(known) : t("Could not complete this operation.");
}

const NODE_BLOCKED_NEXT = msg("A virus scanner may still be checking it. Wait a moment, then try again.");
/** A system without a Node.js build for it,see `unsupported_host_runtime_diagnostic`. */
const NODE_UNSUPPORTED = /(?:^|: )([^:]+ needs Node\.js \S+ or newer), and Domios has no copy that runs on this system\./;

const RUNTIME_RECOVERY_REQUIRED = /runtime recovery required/i;

const runtimeFailures: readonly (readonly [RegExp, string, string])[] = [
  [RUNTIME_RECOVERY_REQUIRED, msg("The agent stopped responding"), msg("Restart it to continue.")],
  [/\bSizeLimit\b|runtime(?: hook state)? size limit/i, msg("This is too much data for the agent"), msg("Send less at once, or start a new conversation.")],
  [/^(?:SpawnFailed\b|Runtime could not start:)/, msg("The agent could not start"), msg("Check that its program is installed, then try again.")],
  [/^(?:ProcessExited\b|Runtime (?:exited|stopped)\b)/, msg("The agent stopped"), msg("Try again to start it.")],
  [/^(?:PipeEof\b|Runtime connection closed)/, msg("The agent closed its connection"), msg("Try again to reconnect.")],
  [/^(?:PipeFailure\b|Runtime \S+ connection failed:)/, msg("Domios lost contact with the agent"), msg("Try again to reconnect.")],
  [/^(?:InvalidFrame\b|Runtime sent an invalid response:)/, msg("Domios could not understand the agent's answer"), msg("Update the agent's program and Domios, then try again.")],
  [/^(?:HookFailed\b|Provider operation failed:)/, msg("The agent could not finish this"), msg("Try again. The details below say what went wrong.")],
  [/^(?:Refused\b|Provider refused:)/, msg("The agent did not accept this"), msg("The details below say why. Fix that, then try again.")],
  [/^(?:PrewriteRefused\b|Input was not sent:)/, msg("Your message was not sent"), msg("Check that the agent is running, then send it again.")],
  [/^(?:Superseded\b|Runtime session changed;)/, msg("The agent restarted in the meantime"), msg("Nothing more was done. Try again in the current conversation.")],
];

/** The daemon's refusals of first-start answers that no longer fit, see `first_run_consent.rs`. */
const FIRST_RUN_ANSWERS_OUTDATED = /\bfirst-run (?:consent|onboarding|picker)\b/i;

const knownNotices: Record<string, readonly [string, string]> = {
  frontend_version_mismatch: [msg("The interface needs an update"), msg("The interface and daemon use incompatible API versions. Update Domios, then reload the interface.")],
  frontend_build_drift: [msg("A newer interface is available"), msg("The daemon was updated, but this page still runs the previous interface. Reload the interface to use the new one.")],
  frontend_build_drift_unreachable: [msg("The interface reload did not take effect"), msg("A reload was attempted, but the daemon is unreachable and this page still runs the previous interface. Reload once the daemon is back.")],
  memory_run_incomplete: [msg("The memory run needs attention"), msg("Some results could not be saved. Review the run report before trying again.")],
  terminal_input_failed: [msg("Terminal input failed"), msg("The terminal could not accept the input. Check the connection before sending again.")],
  automation_unavailable: [msg("Automations could not be loaded"), msg("Retained records may be stale, so stopping is disabled. Refresh to check the current state.")],
  automation_incomplete: [msg("The automation snapshot is incomplete"), msg("Some participants or links are unavailable. Refresh before acting on this snapshot.")],
  blueprint_unavailable: [msg("The Blueprint is unavailable"), msg("It may have been removed. Select another recorded Blueprint to continue.")],
  blueprint_stop_failed: [msg("The Blueprint could not be stopped"), msg("It may still be running. Check its current state before retrying Stop.")],
  blueprint_root_unavailable: [msg("The Blueprint root is unavailable"), msg("This graph cannot be shown. Select another Blueprint or refresh its records.")],
  team_unavailable: [msg("The Team is unavailable"), msg("Its current scope could not be read. Select another Team or refresh to continue.")],
  cron_list_unavailable: [msg("Scheduled jobs could not be loaded"), msg("The current list could not be checked. Refresh before changing a scheduled job.")],
  file_open_failed: [msg("The file could not be opened"), msg("The file or its viewer is unavailable. Check that the file still exists and try again.")],
  analytics_settings_unavailable: [msg("Analytics settings could not be updated"), msg("The saved settings could not be loaded or changed. Refresh and try again.")],
  supporter_status_unavailable: [msg("Supporter status could not be checked"), msg("Saved rows may be stale. Refresh before changing a connection.")],
  supporter_catalogue_unavailable: [msg("The model catalogue is unavailable"), msg("Refresh the catalogue before choosing a model.")],
  supporter_connection_unverified: [msg("The connection could not be verified"), msg("Refresh Supporter status before making changes.")],
  supporter_credit_unavailable: [msg("Supporter credit is unavailable"), msg("Domios uses deterministic results until credit can be checked again. Check the connected adapter's account.")],
  supporter_storage_unavailable: [msg("Supporter spend storage needs attention"), msg("Spend records may be incomplete. Check the adapter and refresh its status.")],
  provider_integration_incomplete: [msg("The harness integration needs repair"), msg("Some integration files are missing or stale. Repair the integration to restore callbacks.")],
};

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? value as Record<string, unknown> : null;

function serialize(input: unknown): string {
  try { return JSON.stringify(input) ?? String(input); } catch { return String(input); }
}

interface UnpackedError {
  raw: string;
  code: string;
  reason?: string;
  className?: string;
  path?: string;
  status: unknown;
  message: string;
  cause?: string;
  detailRaw?: string;
  reported?: string;
  errorText?: string;
  tabState?: string;
  promptQuestion?: string;
  promptKind?: string;
  recoveryCapability?: string;
}

export interface MissingFolderFailure {
  path: string | null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  try { return record(JSON.parse(text.slice(start))); } catch { return null; }
}

const TERMINAL_PROMPT_TITLE = msg("Waiting for an answer in the terminal");
const TERMINAL_AUTH_TITLE = msg("Sign-in needed in the terminal");
const ALIVE_AWAITING_INSPECTION_CAUSE = msg("The agent did not finish starting; its terminal may be asking a question. Open the terminal to answer it.");
const GENERIC_TERMINAL_PROMPT_CAUSE = msg("The agent is waiting for an answer in its terminal. Open the terminal to answer it.");
const TERMINAL_AUTH_CAUSE = msg("The agent is waiting for sign-in in its terminal. Open the terminal to continue.");
const STARTUP_WAIT_KINDS = new Set(["agent_startup_failed", "worker_ack_startup_failed", "agent_startup_overdue"]);
const STRUCTURED_PROMPT_WAIT_KINDS = new Set(["startup_awaiting_prompt", "interactive_prompt_waiting"]);

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function classifyStartupPromptWait(unpacked: UnpackedError): { title: string; cause: string } | null {
  const kind = unpacked.code.toLowerCase();
  const promptKind = unpacked.promptKind?.toLowerCase();
  if (promptKind === "rate_limit" || promptKind === "ratelimited") return null;
  const authPrompt = kind === "startup_awaiting_auth" || promptKind === "auth" || promptKind === "waiting_on_auth";
  const title = authPrompt ? t(TERMINAL_AUTH_TITLE) : t(TERMINAL_PROMPT_TITLE);
  const defaultPromptCause = authPrompt ? t(TERMINAL_AUTH_CAUSE) : t(GENERIC_TERMINAL_PROMPT_CAUSE);
  const aliveAwaitingInspection = unpacked.tabState?.toLowerCase() === "alive_awaiting_inspection";
  if (authPrompt || STRUCTURED_PROMPT_WAIT_KINDS.has(kind)) {
    return { title, cause: unpacked.promptQuestion ?? defaultPromptCause };
  }
  if (STARTUP_WAIT_KINDS.has(kind)) {
    if (unpacked.promptQuestion) return { title, cause: unpacked.promptQuestion };
    if (aliveAwaitingInspection || unpacked.recoveryCapability === "interactive_child_pty") {
      return { title, cause: t(ALIVE_AWAITING_INSPECTION_CAUSE) };
    }
    return null;
  }
  if (aliveAwaitingInspection) {
    return { title, cause: unpacked.promptQuestion ?? t(ALIVE_AWAITING_INSPECTION_CAUSE) };
  }
  return null;
}

function unpack(input: unknown): UnpackedError {
  const object = record(input);
  const raw = input == null ? "" : typeof input === "string" ? input : typeof object?.body === "string" ? object.body
    : input instanceof Error ? input.message : typeof object?.raw === "string" ? object.raw
    : typeof object?.message === "string" ? object.message : serialize(input);
  const parsed = parseJsonObject(raw) ?? object;
  const errorField = parsed?.error;
  const errorObject = record(errorField) ?? (typeof errorField === "string" ? parseJsonObject(errorField) : null);
  const detail = errorObject ?? parsed;
  const nestedDetail = typeof detail?.detail === "string" ? parseJsonObject(detail.detail) : null;
  const outerCode = nonEmptyString(object?.code) ?? nonEmptyString(object?.kind);
  const detailCode = nonEmptyString(detail?.code) ?? nonEmptyString(detail?.kind);
  const effectiveDetail = !outerCode && (!detailCode || detailCode === "tab_busy_refused") && nestedDetail ? nestedDetail : detail;
  const recovery = record(object?.recovery) ?? record(effectiveDetail?.recovery) ?? record(detail?.recovery);
  return { raw,
    code: String(outerCode ?? effectiveDetail?.code ?? effectiveDetail?.kind ?? detail?.code ?? detail?.kind ?? ""),
    reason: nonEmptyString(object?.reason) ?? nonEmptyString(effectiveDetail?.reason) ?? nonEmptyString(detail?.reason),
    className: nonEmptyString(object?.class) ?? nonEmptyString(effectiveDetail?.class) ?? nonEmptyString(detail?.class),
    path: nonEmptyString(object?.path) ?? nonEmptyString(effectiveDetail?.path) ?? nonEmptyString(detail?.path),
    status: detail?.status ?? object?.status,
    message: typeof effectiveDetail?.message === "string" ? effectiveDetail.message : typeof detail?.message === "string" ? detail.message : raw,
    cause: typeof effectiveDetail?.cause === "string" ? effectiveDetail.cause : typeof detail?.cause === "string" ? detail.cause : undefined,
    detailRaw: typeof detail?.raw === "string" ? detail.raw : undefined,
    reported: typeof effectiveDetail?.message === "string" ? effectiveDetail.message : typeof detail?.message === "string" ? detail.message : undefined,
    errorText: typeof errorField === "string" && !errorObject ? nonEmptyString(errorField) : undefined,
    tabState: nonEmptyString(object?.tab_state) ?? nonEmptyString(detail?.tab_state),
    promptQuestion: nonEmptyString(object?.prompt_question) ?? nonEmptyString(detail?.prompt_question)
      ?? nonEmptyString(object?.question) ?? nonEmptyString(detail?.question),
    promptKind: nonEmptyString(object?.prompt_kind) ?? nonEmptyString(detail?.prompt_kind),
    recoveryCapability: nonEmptyString(recovery?.capability) };
}

/** Recognizes typed missing-folder refusals (`workspace_cwd_missing` / `requires_workspace_repair`), including double-encoded transport bodies. */
export function parseMissingFolderFailure(input: unknown, fallbackPath?: string | null): MissingFolderFailure | null {
  if (input == null || input === "") return null;
  const unpacked = unpack(input);
  const kind = unpacked.code.toLowerCase();
  const className = unpacked.className?.toLowerCase();
  if (kind !== "workspace_cwd_missing" && className !== "requires_workspace_repair") return null;
  return { path: unpacked.path ?? nonEmptyString(fallbackPath) ?? null };
}

export function findMissingFolderFailure(inputs: readonly unknown[], fallbackPath?: string | null): MissingFolderFailure | null {
  for (const input of inputs) {
    const parsed = parseMissingFolderFailure(input, fallbackPath);
    if (parsed) return parsed;
  }
  return null;
}

export function describeRuntimeConnectionError(input: unknown): ErrorDescription {
  const {raw, code, reported: message} = unpack(input);
  const agent = raw.match(NODE_NOT_DOWNLOADED)?.[1];
  if (agent) return { title: t("{agent} needs Node.js, and it could not be downloaded. Check your internet connection, then try again.", { agent }), cause: "", actions: ["retry"], raw };
  const blocked = raw.match(NODE_BLOCKED)?.[1];
  if (blocked) return { title: t("{blocked} needs Node.js, and the copy Domios downloaded did not start. {next}", { blocked, next: t(NODE_BLOCKED_NEXT) }), cause: "", actions: ["retry"], raw };
  const unsupported = raw.match(NODE_UNSUPPORTED)?.[1];
  if (unsupported) return { title: t("{unsupported}. Install Node.js, then try again.", { unsupported }), cause: "", actions: ["retry"], raw };
  const summaries: Record<string, string> = {
    provider_refused: msg("The agent refused this operation."),
    authentication_required: msg("Sign in to continue."),
    binding_mismatch: msg("The conversation no longer matches this tab."),
    protocol_error: msg("The agent could not complete the connection."),
    // i18n-ignore: msg key translated by t(summaries[code]) below
    conversationMissing: MISSING_CONVERSATION_TITLE,
    session_store_unavailable: msg("The recorded session store for this conversation is unavailable."),
    deadline: msg("The agent did not respond in time."),
  };
  const summary = Object.prototype.hasOwnProperty.call(summaries, code) ? t(summaries[code]) : t("The connection to the agent could not be completed.");
  const reported = code && message ? message.trim() : "";
  const title = reported && !/https?:\/\/|\/api\/|\bHTTP\s+\d{3}\b|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i.test(reported)
    && reported.length <= 512 && !reported.toLowerCase().replace(/[^a-z0-9]/g, "").includes(code.toLowerCase().replace(/[^a-z0-9]/g, "")) ? reported : summary;
  return {title, cause:"", actions:["retry"], raw};
}

export function isPendingRuntimeDeadline(input: unknown): boolean {
  const unpacked = unpack(input);
  const { raw, code } = unpacked;
  const kind = code.toLowerCase();

  if (kind === "during_turn_switch_incident" || /mid-turn model switch incident/i.test(raw) || RUNTIME_RECOVERY_REQUIRED.test(raw)) return false;
  if (classifyStartupPromptWait(unpacked)) return false;
  if (kind) return ["runtime_deadline", "deadline", "deadline_exceeded"].includes(kind);
  if (/^(?:SpawnFailed|ProcessExited|PipeEof|PipeFailure|InvalidFrame|HookFailed|Refused|PrewriteRefused|Superseded)\b/i.test(raw.trim())) return false;
  return /\bdeadline\b|runtime did not respond in time/i.test(raw);
}

export function describeError(input: unknown, context: ErrorContext = {}): ErrorDescription {
  const unpacked = unpack(input);
  const { raw, code, status, message, cause, detailRaw } = unpacked;
  const switching = context.operation === "switching providers" || code.startsWith("provider_switch_") || /\bprovider_switch_\w+/.test(raw);
  const details = switching ? message.replace(/^Error:\s*/, "").slice(0, 2048) : raw;
  const result = (title: string, causeText: string, actions: ErrorAction[], pending = false): ErrorDescription => ({ title, cause: causeText, actions, raw: details, ...(pending ? { pending: true } : {}) });
  const kind = code.toLowerCase();
  if (kind === "workspace_close_failed" || /close_scope_busy|close_inventory_busy|close_inventory_timeout|workspace Team cleanup failed/.test(raw)) {
    const reason = /close_scope_busy|close_inventory_busy|Workspace is closing/.test(raw)
      ? t("Another close is still in progress. Wait for it to finish, then try again.")
      : /close_inventory_timeout/.test(raw)
        ? t("Checking what would close took too long. The workspace stays open. Try again.")
        : /cleanup failed|cleanup errors/.test(raw)
          ? t("Some Team resources could not be closed. Review the details and try again.")
          : t("The workspace could not be closed. Review the details and try again.");
    return { ...result(t("Could not close this workspace."), reason, ["retry"]), raw: detailRaw ?? details };
  }
  if (kind === AUTHORED_CAUSE && message.trim()) return { title: message.trim(), cause: "", actions: [], raw: detailRaw ?? "" };
  const commandRefusal = describeCommandRefusal(kind, context.providerName, message)
    ?? describeCommandRefusal((unpacked.reason ?? "").toLowerCase(), context.providerName, message);
  if (commandRefusal) return { title: commandRefusal, cause: "", actions: [], raw: "" };
  if (kind === "client_capacity" || /client_capacity:|Mux client capacity reached before dispatch/.test(raw)) {
    return result(t("This action could not be sent yet."), "", ["retry"], true);
  }
  const withoutNode = raw.match(NODE_NOT_DOWNLOADED)?.[1];
  if (withoutNode) return result(t("Node.js could not be downloaded"), t("{provider} needs it to run. Check your internet connection, then try again.", { provider: withoutNode }), ["retry"]);
  const blocked = raw.match(NODE_BLOCKED)?.[1];
  if (blocked) return result(t("Node.js did not start"), t("{blocked} needs it to run. {next}", { blocked, next: t(NODE_BLOCKED_NEXT) }), ["retry"]);
  const unsupported = raw.match(NODE_UNSUPPORTED)?.[1];
  if (unsupported) return result(t("Node.js is not installed"), t("{unsupported}. Install Node.js, then try again.", { unsupported }), ["retry"]);
  if (FIRST_RUN_ANSWERS_OUTDATED.test(raw)) {
    return result(t("The setup changed while it was open"), t("Nothing was started. Start again to see the current questions."), ["retry"]);
  }
  const refusal = parseAccountRefusal(input);
  if (refusal) {
    const name = refusal.providerName;
    if (refusal.code === "provider_signed_out") {
      return result(t("{name} is signed out", { name }), t("Sign in to {name}, then start it again.", { name }), ["sign-in", "retry"]);
    }
    if (refusal.code === "provider_at_limit") {
      return result(t("{name} has reached its limit", { name }), refusal.resetsAtMs === null
        ? t("Wait for the limit to reset, or use another account or harness.")
        : t("The limit resets at {time}. Until then, use another account or harness.", { time: formatTime(refusal.resetsAtMs) }), ["retry"]);
    }
    return result(t("This {name} account is being removed", { name }), t("Choose another account, or wait until the removal finishes."), ["retry"]);
  }
  if (switching) {
    const cooldown = raw.match(/provider_switch_rate_limited:\s*(\d+)|RateLimited\s*\{\s*retry_after_secs:\s*(\d+)/);
    if (cooldown) {
      const seconds = Number(cooldown[1] ?? cooldown[2]);
      if (Number.isSafeInteger(seconds) && seconds > 0) return {
        ...result(t("The tab just restarted"), t("You can switch in {seconds} s.", { seconds }), []), raw: `Restart cooldown: ${seconds} seconds`, retryAfterSeconds: seconds,
      };
    }
    if (kind === "provider_switch_in_progress" || /\bprovider_switch_in_progress\b/.test(raw)) {
      return result(t("The tab is restarting or switching providers"), t("Wait for it to finish, then try again."), ["retry"]);
    }
    if (kind === "provider_switch_binding_refused" || /\bprovider_switch_binding_refused\b/i.test(raw)) {
      return result(t("The task binding could not be carried"), t("The current task attempt could not be verified for this switch. Check the details before switching again."), []);
    }
    if (kind === "provider_switch_binding_missing" || /\bprovider_switch_binding_missing\b/i.test(raw)) {
      return result(t("The conversation binding is unavailable"), t("The switch requires a verified session binding. Check the details before switching again."), []);
    }
    const historyUnverified = kind === "provider_switch_history_unverified"
      || kind === "provider_switch_resume_unverified"
      || /\bprovider_switch_(?:history|resume)_unverified\b/.test(raw);
    const historyUnavailable = kind === "provider_switch_history_unavailable"
      || /\bprovider_switch_history_unavailable\b/.test(raw);
    if (historyUnverified || historyUnavailable) {
      const provider = context.providerName?.trim();
      const sourceStopped = /\[source_stopped\]/.test(raw);
      return result(
        provider
          ? t("This chat can't go back to {provider}", { provider })
          : t("This chat can't go back"),
        sourceStopped
          ? provider
            ? t("Part of its history can't be confirmed. The previous agent stopped — start it again in this tab, or open a new tab to use {provider}.", { provider })
            : t("Part of its history can't be confirmed. The previous agent stopped — start it again in this tab, or open a new tab to use that provider.")
          : provider
            ? t("Part of its history can't be confirmed. The chat stays as it is. To use {provider}, open a new tab.", { provider })
            : t("Part of its history can't be confirmed. The chat stays as it is. Open a new tab to use that provider."),
        historyUnavailable && !sourceStopped ? ["retry"] : [],
      );
    }
    if (/\bprovider_switch_superseded\b|runtime transcript binding (?:is not current|changed)/i.test(raw)) {
      return result(t("The conversation changed before the switch"), t("Reopen this dialog and try again."), ["retry"]);
    }
    if (/\bprovider_switch_(?:busy|background_work)\b/.test(raw)) {
      return result(t("The agent still has work running"), t("Wait for it to finish, or choose Stop and switch."), []);
    }
    if (kind === "provider_switch_auth_timeout" || /\bprovider_switch_auth_timeout\b/.test(raw)) {
      return result(t("The provider authentication check timed out"), t("Try switching again."), ["retry"]);
    }
    if (kind === "provider_switch_auth_required" || /\bprovider_switch_auth_required\b/.test(raw)) {
      return result(t("Sign in to the target provider"), t("Then try switching again."), ["sign-in", "retry"]);
    }
    if (kind === "provider_switch_auth_unknown" || /\bprovider_switch_auth_unknown\b/.test(raw)) {
      return result(t("The target authentication could not be verified"), t("Check the target provider's sign-in status, then retry the switch."), ["retry"]);
    }
    if (kind === "provider_switch_unavailable" || /\bprovider_switch_unavailable\b|Provider not installed:/i.test(raw)) {
      return result(context.providerName ? t("{provider} isn't installed on this machine", { provider: context.providerName }) : t("The target provider is unavailable"), t("Install it, then switch again."), ["check-executable", "retry"]);
    }
    if (kind === "provider_switch_source_stopping" || /\bprovider_switch_source_stopping\b/.test(raw)) {
      return result(t("The previous agent is still closing"), t("Wait a moment and try again once it finishes closing."),
        ["retry"],
      );
    }
    if (kind === "provider_switch_handoff_failed" || /\bprovider_switch_handoff_failed\b/.test(raw)) {
      if (/\bsubmit_unconfirmed\b/.test(raw)) {
        return result(t("Switched harness, but handoff confirmation timed out"), t("The tab is already on the new harness and the handoff was sent — check the tab instead of switching again."),
          [],
        );
      }
      return result(t("Switched harness, but the handoff message was not delivered"), t("The tab is already on the new harness — send a message in the tab to continue."),
        [],
      );
    }
    return result(t("The provider could not be switched"), t("Try again, or check the details if it keeps happening."), ["retry"]);
  }
  if (kind === "tab_busy") {
    const reason = unpacked.reason?.toLowerCase() ?? "";
    const reportedBackground = reason === "tab_busy_background_work" && unpacked.errorText
      && unpacked.errorText.startsWith("Background work is running")
      && unpacked.errorText.length <= 240
      && !/https?:\/\/|\/api\/|\bHTTP\s+\d{3}\b|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i.test(unpacked.errorText)
      ? unpacked.errorText
      : undefined;
    const busyCause = reportedBackground ?? ({
      tab_busy_working: t("The agent is working."),
      tab_busy_background_work: t("Background work is running. Stop it or wait for it to finish before sleeping this tab."),
      tab_busy_sending_message: t("A message is being sent."),
      tab_busy_awaiting_answer: t("It is waiting for your answer."),
    } as Record<string, string>)[reason] ?? t("The agent is working.");
    return { title: t("This tab can't sleep yet"), cause: busyCause, actions: [], raw: "" };
  }
  if (kind === "protected_tab") return { title: t("Pinned tabs stay awake"), cause: "", actions: [], raw: "" };
  if (kind === "already_asleep") return { title: t("This tab is already asleep"), cause: "", actions: [], raw: "" };
  if (kind === "not_agent_tab") return { title: t("This tab can't sleep"), cause: t("Only agent tabs can sleep."), actions: [], raw: "" };
  if (kind === "lifecycle_conflict" && context.operation === "putting this tab to sleep") {
    return { title: t("This tab can't sleep yet"), cause: t("The tab is changing state."), actions: [], raw: "" };
  }
  if (kind === "reorder_failed") return result(t("Could not save the new order"), message || t("Refresh the workspace and try again."), ["retry"]);
  if (kind === "tab_rename_failed") return result(t("Could not rename the tab"), message || t("The previous name was restored. Try again."), ["retry"]);
  if (kind === "tab_close_refused") return result(message || t("The close was refused."), t("The tab stays open."), []);
  if (kind === "team_close_refused") {
    return {
      title: message || t("The close was refused."),
      cause: cause || t("The Team stays open."),
      actions: [],
      raw: detailRaw ?? details,
    };
  }
  if (kind === "workspace_close_refused") {
    return {
      title: message || t("The close was refused."),
      cause: cause || t("The workspace stays open."),
      actions: [],
      raw: detailRaw ?? details,
    };
  }
  const spawn = /spawn|createprocess|executable|shell/i.test(raw);
  // OS codes are interpreted only in spawn errors; e.g. ENOENT elsewhere may mean an attachment.
  const inferred = !code;
  if (kind === "during_turn_switch_incident" || /mid-turn model switch incident/i.test(raw)) {
    const waiting = /unrecognized confirmation is waiting/i.test(raw);
    return result(waiting ? t("An unrecognized confirmation is waiting") : t("Model switch did not apply"),
      waiting ? t("The harness is waiting on a confirmation Domios could not recognize. Review the tab's terminal.") : t("The harness did not confirm the model switch. Review the incident details."), []);
  }
  const startupPrompt = classifyStartupPromptWait(unpacked);
  if (startupPrompt) return result(startupPrompt.title, startupPrompt.cause, ["open-terminal", "retry"]);
  const known = Object.prototype.hasOwnProperty.call(knownNotices, kind) ? knownNotices[kind] : undefined;
  if (known) return result(t(known[0]), t(known[1]), ["retry"]);
  if (kind === "panel_load_failed") return result(t("This panel could not load"), t("Its code did not arrive, and the browser keeps that failure until the interface reloads. The rest of Domios is still running."), []);
  if (kind === "frontend_crash") return result(t("The interface could not render"), t("The daemon and terminals may still be running. Reload the interface, or leave this location to open safely on this machine."), []);
  if (kind === "plugin_load_failed") return result(t("The plugin could not load"), t("This plugin is unavailable. Review the details, then update or reinstall it before trying again."), ["retry"]);
  if (kind === "plugin_reload_failed") return result(t("The plugin could not reload"), t("The previous version is still running. Review the details and retry after fixing the plugin."), ["retry"]);
  if (kind === "plugin_removed" || kind === "chat_backend_plugin_removed") return result(t("This chat's plugin was removed"), t("Open a new session with an installed harness to continue."), []);
  if (kind === "mesh_partial_failure") return result(t("Some mesh resources could not be refreshed"), t("The last known resources remain visible. Refresh the connection before acting on stale results."), ["retry"]);
  if (kind === "close_inventory_unavailable" || inferred && /close (?:inventory|status)/i.test(context.operation ?? "")) {
    return result(t("The close status could not be checked"), t("Domios could not check which resources are still open. Retry before closing the workspace or Team."), ["retry"]);
  }
  if (kind === "close_failed" || inferred && /close|closing|still open/i.test(context.operation ?? "")) {
    return result(t("The workspace or Team could not close"), t("Some resources may still be open. Review the details and retry to finish closing."), ["retry"]);
  }
  if (kind === "workspace_cwd_missing" || unpacked.className?.toLowerCase() === "requires_workspace_repair"
    || inferred && spawn && /os error (?:267|3)\b|enotdir|cwd.*(?:not found|no such|does not exist)/i.test(raw)) {
    const missingPath = unpacked.path ?? context.cwd;
    return result(t("The tab's folder no longer exists"), missingPath
      ? t("This tab was started in {path}, which is no longer available. Choose its new location to continue.", { path: missingPath })
      : t("The tab's starting folder is no longer available. Choose its new location to continue."), ["choose-folder"]);
  }
  if (["attachment_too_large", "payload_too_large"].includes(kind) || inferred && (status === 413 || /HTTP 413\b/.test(raw))) {
    return result(t("The attachment is too large"), t("This file exceeds the attachment limit and could not be sent. Choose a smaller file."), ["choose-smaller-file"]);
  }
  const neighborRefusal = describeNeighborWakeRefusal(input);
  if (neighborRefusal) {
    return result(
      neighborRefusal.title,
      neighborRefusal.cause,
      ["check-access", "retry"],
      neighborRefusal.pending === true,
    );
  }
  if (["provider_auth_lost", "auth_required", "unauthorized", "signed_out"].includes(kind) || inferred && (status === 401 || /\b(?:unauthorized|authentication required|signed.?out|token expired)\b/i.test(raw))) {
    return result(t("Sign in to continue"), t("The harness no longer accepts this session's credentials. Sign in again to restore access."), ["sign-in"]);
  }
  if (["provider_access_lost", "access_denied", "forbidden"].includes(kind) || inferred && (status === 403 || /access denied|permission denied|eacces|eperm|os error (?:5|13)\b/i.test(raw))) {
    return result(t("Access was denied"), t("Domios could not access the requested resource. Check its permissions before trying again."), ["check-access", "retry"]);
  }
  if (isPendingRuntimeDeadline(input)) {
    return result(t("The agent is taking longer than usual"), t("It is still working. This message goes away when it answers."), [], true);
  }
  const notInstalled = parseProviderNotInstalled(raw);
  if (notInstalled) {
    return result(
      t("{provider} isn't installed", { provider: notInstalled.displayName }),
      notInstalled.installCommand
        ? t("Install {provider} to start this agent, then retry.", { provider: notInstalled.displayName })
        : t("Install {provider} on this machine, then retry.", { provider: notInstalled.displayName }),
      ["check-executable", "retry"],
    );
  }
  if (kind === "executable_missing" || inferred && spawn && /enoent|os error 2\b|executable.*(?:not found|missing)/i.test(raw)) {
    return result(t("The program could not be found"), t("The shell or agent program is unavailable. Check that it is installed and its path is correct."), ["check-executable", "retry"]);
  }
  const runtime = inferred ? runtimeFailures.find(([pattern]) => pattern.test(raw)) : undefined;
  if (isSessionStoreUnavailable(input)) {
    return result(t("The recorded session store is unavailable"), t("History is shown read-only. Restore the expected store location, then retry to resume this session."),
      ["retry"],
    );
  }
  // The start-new-conversation action already says what to do, so no cause repeats it.
  if (isMissingRuntimeConversation(input)) return result(t(MISSING_CONVERSATION_TITLE), "", ["start-new-conversation"]);
  if (runtime) return result(t(runtime[1]), t(runtime[2]), ["retry"]);
  if (kind === "spawn_failed" || inferred && spawn) {
    return result(t("The tab could not start"), t("Domios could not start the shell or agent. Check its program and starting folder, then try again."), ["retry"]);
  }
  if (kind === "chat_backend_inbound_plain_text_required_before_admission" || /\bchat_backend_inbound_plain_text_required_before_admission\b/.test(raw)) {
    return result(t("This harness accepts plain text only"), t("Remove attachments before sending, or update the harness to support attachments."), []);
  }
  return {
    ...result(operationFailureTitle(context.operation),
      t("The operation could not finish. Review the details before trying again."), ["retry"]),
    genericFallback: true,
  };
}

function describeCommandRefusal(kind: string, providerName?: string, message?: string): string | null {
  const agent = providerName?.split(" · ")[0].trim() || t("This agent");
  switch (kind) {
    case "clear_extra_input": return t("/clear takes no text after it");
    case "clear_agent_working": return t("The agent is working. Stop it or wait, then clear.");
    case "clear_background_work": return t("Background work is running. Stop it or wait, then clear.");
    case "clear_waiting_for_answer": return t("Answer the question first, then clear.");
    case "clear_message_in_flight": return t("A message is still being sent. Wait for it, then clear.");
    case "clear_conversation_moved": return t("This chat already shows another conversation. Look at it, then try again.");
    case "clear_task_bound": return t("This chat works on a task and needs its history. Open a new chat.");
    case "clear_unsupported": return t("{agent} can't clear its context here. Open a new chat instead.", { agent });
    case "compact_extra_input": return t("/compact takes no text after it");
    case "compact_agent_working": return t("The agent is working. Stop it or wait, then compact.");
    case "compact_waiting_for_answer": return t("Answer the question first, then compact.");
    case "compact_unsupported": return t("{agent} can't compact its context here. Open a new chat instead.", { agent });
    case "compact_not_ready": return t("The agent is still starting. Try /compact again in a moment.");
    case "compact_already_running": return t("Context compaction is already in progress.");
    case "compact_conversation_moved": return t("This chat already shows another conversation. Look at it, then try again.");
    case "compact_refused": {
      const clean = message?.trim();
      return clean && !/https?:\/\/|\/api\/|\bHTTP\s+\d{3}\b/.test(clean)
        ? clean
        : t("Context compaction could not finish. Try again in a moment.");
    }
    case "compact_unconfirmed": return t("Compaction wasn't confirmed. Wait a moment before trying again.");
    case "stop_refused": {
      const clean = message?.trim();
      return clean && !/https?:\/\/|\/api\/|\bHTTP\s+\d{3}\b|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i.test(clean)
        ? clean
        : t("The agent couldn't stop this turn. Try again in a moment.");
    }
    case "stop_superseded": return t("The session restarted while stopping. Check the chat before trying again.");
    case "stop_unconfirmed": return t("The agent didn't confirm that it stopped. Wait a moment and try again.");
    default: return null;
  }
}
