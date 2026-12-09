import { parseProviderNotInstalled } from "./providerNotInstalled";

export type ErrorAction = "choose-folder" | "retry" | "sign-in" | "check-access" | "choose-smaller-file" | "check-executable" | "start-new-conversation" | "open-terminal";
export interface ErrorDescription {
  title: string;
  cause: string;
  actions: ErrorAction[];
  raw: string;
  pending?: boolean;
  retryAfterSeconds?: number;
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

export const MISSING_CONVERSATION_TITLE = "The agent no longer has this conversation, so it can't continue.";

export function isMissingRuntimeConversation(input: unknown): boolean {
  const {raw, code} = unpack(input);
  // Transport errors prefix the daemon's message with the route and status, e.g. "... HTTP 409: ConversationMissing: ...".
  return code === "conversationMissing" || /(?:^|:\s)ConversationMissing:/.test(raw);
}

export function isSessionStoreUnavailable(input: unknown): boolean {
  const { raw, code } = unpack(input);
  return code === "session_store_unavailable" || code === "sessionStoreUnavailable" || /(?:^|:\s)Session store unavailable \(/.test(raw);
}

const RUNTIME_RECOVERY_REQUIRED = /runtime recovery required/i;

const runtimeFailures: readonly (readonly [RegExp, string, string])[] = [
  [RUNTIME_RECOVERY_REQUIRED, "The agent runtime needs recovery", "The runtime stopped responding. Restart it to continue."],
  [/\bSizeLimit\b|runtime(?: hook state)? size limit/i, "The agent runtime exceeded its size limit", "The runtime could not accept more data. Review the details and start a new session if needed."],
  [/^(?:SpawnFailed\b|Runtime could not start:)/, "The agent runtime could not start", "The runtime program failed to start. Check its installation before trying again."],
  [/^(?:ProcessExited\b|Runtime (?:exited|stopped)\b)/, "The agent runtime stopped", "The runtime process ended. Retry to reconnect to the agent."],
  [/^(?:PipeEof\b|Runtime connection closed)/, "The connection to the agent runtime closed", "The runtime connection ended. Retry to reconnect."],
  [/^(?:PipeFailure\b|Runtime \S+ connection failed:)/, "The connection to the agent runtime failed", "Domios could not communicate with the runtime. Retry to reconnect."],
  [/^(?:InvalidFrame\b|Runtime sent an invalid response:)/, "The agent runtime sent an invalid response", "Domios could not read the runtime response. Review the details and retry."],
  [/^(?:HookFailed\b|Provider operation failed:)/, "The harness plugin failed while handling a response", "The plugin could not finish this operation. Review its details before retrying."],
  [/^(?:Refused\b|Provider refused:)/, "The harness refused the operation", "The harness did not allow this operation. Review the details before trying again."],
  [/^(?:PrewriteRefused\b|Input was not sent:)/, "The input could not be sent to the agent runtime", "The runtime did not accept the input. Check the agent before retrying."],
  [/^(?:Superseded\b|Runtime session changed;)/, "The agent session changed and the operation was canceled", "This operation belonged to an earlier session. Check the current session before continuing."],
];

const knownNotices: Record<string, readonly [string, string]> = {
  frontend_version_mismatch: ["The interface needs an update", "The interface and daemon use incompatible API versions. Update Domios, then reload the interface."],
  frontend_build_drift: ["A newer interface is available", "The daemon was updated, but this page still runs the previous interface. Reload the interface to use the new one."],
  frontend_build_drift_unreachable: ["The interface reload did not take effect", "A reload was attempted, but the daemon is unreachable and this page still runs the previous interface. Reload once the daemon is back."],
  memory_run_incomplete: ["The memory run needs attention", "Some results could not be saved. Review the run report before trying again."],
  terminal_input_failed: ["Terminal input failed", "The terminal could not accept the input. Check the connection before sending again."],
  automation_unavailable: ["Automations could not be loaded", "Retained records may be stale, so stopping is disabled. Refresh to check the current state."],
  automation_incomplete: ["The automation snapshot is incomplete", "Some participants or links are unavailable. Refresh before acting on this snapshot."],
  blueprint_unavailable: ["The Blueprint is unavailable", "It may have been removed. Select another recorded Blueprint to continue."],
  blueprint_stop_failed: ["The Blueprint could not be stopped", "It may still be running. Check its current state before retrying Stop."],
  blueprint_root_unavailable: ["The Blueprint root is unavailable", "This graph cannot be shown. Select another Blueprint or refresh its records."],
  team_unavailable: ["The Team is unavailable", "Its current scope could not be read. Select another Team or refresh to continue."],
  cron_list_unavailable: ["Scheduled jobs could not be loaded", "The current list could not be checked. Refresh before changing a scheduled job."],
  file_open_failed: ["The file could not be opened", "The file or its viewer is unavailable. Check that the file still exists and try again."],
  analytics_settings_unavailable: ["Analytics settings could not be updated", "The saved settings could not be loaded or changed. Refresh and try again."],
  supporter_status_unavailable: ["Supporter status could not be checked", "Saved rows may be stale. Refresh before changing a connection."],
  supporter_catalogue_unavailable: ["The model catalogue is unavailable", "Refresh the catalogue before choosing a model."],
  supporter_connection_unverified: ["The connection could not be verified", "Refresh Supporter status before making changes."],
  supporter_credit_unavailable: ["Supporter credit is unavailable", "Domios uses deterministic results until credit can be checked again. Check the connected adapter's account."],
  supporter_storage_unavailable: ["Supporter spend storage needs attention", "Spend records may be incomplete. Check the adapter and refresh its status."],
  provider_integration_incomplete: ["The harness integration needs repair", "Some integration files are missing or stale. Repair the integration to restore callbacks."],
};

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? value as Record<string, unknown> : null;

function serialize(input: unknown): string {
  try { return JSON.stringify(input) ?? String(input); } catch { return String(input); }
}

interface UnpackedError {
  raw: string;
  code: string;
  status: unknown;
  message: string;
  cause?: string;
  detailRaw?: string;
  reported?: string;
  tabState?: string;
  promptQuestion?: string;
  failureReason?: string;
  recoveryCapability?: string;
}

const TERMINAL_PROMPT_TITLE = "Waiting for an answer in the terminal";
const ALIVE_AWAITING_INSPECTION_CAUSE = "The agent did not finish starting; its terminal may be asking a question. Open the terminal to answer it.";
const GENERIC_TERMINAL_PROMPT_CAUSE = "The agent is waiting for an answer in its terminal. Open the terminal to answer it.";
const STARTUP_WAIT_KINDS = new Set(["agent_startup_failed", "worker_ack_startup_failed", "agent_startup_overdue"]);
const STRUCTURED_PROMPT_WAIT_KINDS = new Set(["startup_awaiting_prompt", "interactive_prompt_waiting"]);

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function promptCauseFromStructuredReason(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const ownerDeadline = trimmed.match(/(?:^|:\s)owner prompt was not answered before the \d+ minute deadline:\s*(.+)$/i);
  if (ownerDeadline) return ownerDeadline[1].trim() || GENERIC_TERMINAL_PROMPT_CAUSE;
  const directoryTrust = trimmed.match(/(?:^|:\s)active directory-trust prompt(?::\s*(.+))?$/i);
  if (directoryTrust) return directoryTrust[1]?.trim() || "The agent is waiting for folder trust confirmation. Open the terminal to answer it.";
  if (/(?:^|:\s)active provider prompt$/i.test(trimmed)) return GENERIC_TERMINAL_PROMPT_CAUSE;
  const providerDialog = trimmed.match(/(?:^|:\s)provider classified (WaitingOnAuth|UpdatePrompt|RateLimited|ClarifyingQuestion) dialog$/i);
  if (providerDialog) {
    switch (providerDialog[1].toLowerCase()) {
      case "waitingonauth": return "The agent is waiting for sign-in confirmation. Open the terminal to answer it.";
      case "updateprompt": return "The agent is waiting on an update prompt. Open the terminal to answer it.";
      case "ratelimited": return "The agent hit a rate-limit prompt. Open the terminal to review or answer it.";
      default: return GENERIC_TERMINAL_PROMPT_CAUSE;
    }
  }
  const blockedPrompt = trimmed.match(/^blocked on provider (directory-trust|authentication|update|rate-limit|question|permission) prompt;/i);
  if (blockedPrompt) {
    switch (blockedPrompt[1].toLowerCase()) {
      case "directory-trust": return "The agent is waiting for folder trust confirmation. Open the terminal to answer it.";
      case "authentication": return "The agent is waiting for sign-in confirmation. Open the terminal to answer it.";
      case "update": return "The agent is waiting on an update prompt. Open the terminal to answer it.";
      case "rate-limit": return "The agent hit a rate-limit prompt. Open the terminal to review or answer it.";
      default: return GENERIC_TERMINAL_PROMPT_CAUSE;
    }
  }
  return null;
}

function classifyStartupPromptWait(unpacked: UnpackedError): { title: string; cause: string } | null {
  const kind = unpacked.code.toLowerCase();
  const aliveAwaitingInspection = unpacked.tabState?.toLowerCase() === "alive_awaiting_inspection";
  const structuredCause = (unpacked.failureReason ? promptCauseFromStructuredReason(unpacked.failureReason) : null)
    ?? promptCauseFromStructuredReason(unpacked.raw);
  if (STRUCTURED_PROMPT_WAIT_KINDS.has(kind)) {
    return { title: TERMINAL_PROMPT_TITLE, cause: unpacked.promptQuestion ?? structuredCause ?? GENERIC_TERMINAL_PROMPT_CAUSE };
  }
  if (STARTUP_WAIT_KINDS.has(kind)) {
    if (unpacked.promptQuestion) return { title: TERMINAL_PROMPT_TITLE, cause: unpacked.promptQuestion };
    if (structuredCause) return { title: TERMINAL_PROMPT_TITLE, cause: structuredCause };
    if (aliveAwaitingInspection || unpacked.recoveryCapability === "interactive_child_pty") {
      return { title: TERMINAL_PROMPT_TITLE, cause: ALIVE_AWAITING_INSPECTION_CAUSE };
    }
    return null;
  }
  if (aliveAwaitingInspection) {
    return { title: TERMINAL_PROMPT_TITLE, cause: unpacked.promptQuestion ?? structuredCause ?? ALIVE_AWAITING_INSPECTION_CAUSE };
  }
  if (!kind && structuredCause) {
    return { title: TERMINAL_PROMPT_TITLE, cause: unpacked.promptQuestion ?? structuredCause };
  }
  return null;
}

function unpack(input: unknown): UnpackedError {
  const object = record(input);
  const raw = input == null ? "" : typeof input === "string" ? input : typeof object?.body === "string" ? object.body
    : input instanceof Error ? input.message : typeof object?.raw === "string" ? object.raw
    : typeof object?.message === "string" ? object.message : serialize(input);
  let parsed = object;
  const start = raw.indexOf("{");
  if (start >= 0) {
    try { parsed = record(JSON.parse(raw.slice(start))) ?? object; } catch { /* Transport messages may not be JSON. */ }
  }
  const detail = record(parsed?.error) ?? parsed;
  const recovery = record(object?.recovery) ?? record(detail?.recovery);
  return { raw, code: String(object?.code ?? object?.kind ?? detail?.code ?? detail?.kind ?? ""), status: detail?.status ?? object?.status,
    message: typeof detail?.message === "string" ? detail.message : raw,
    cause: typeof detail?.cause === "string" ? detail.cause : undefined,
    detailRaw: typeof detail?.raw === "string" ? detail.raw : undefined,
    reported: typeof detail?.message === "string" ? detail.message : undefined,
    tabState: nonEmptyString(object?.tab_state) ?? nonEmptyString(detail?.tab_state),
    promptQuestion: nonEmptyString(object?.prompt_question) ?? nonEmptyString(detail?.prompt_question)
      ?? nonEmptyString(object?.question) ?? nonEmptyString(detail?.question),
    failureReason: nonEmptyString(object?.failure_reason) ?? nonEmptyString(detail?.failure_reason),
    recoveryCapability: nonEmptyString(recovery?.capability) };
}

export function describeRuntimeConnectionError(input: unknown): ErrorDescription {
  const {raw, code, reported: message} = unpack(input);
  const summaries: Record<string, string> = {
    provider_refused: "The agent refused this operation.",
    authentication_required: "Sign in to continue.",
    binding_mismatch: "The conversation no longer matches this tab.",
    protocol_error: "The agent could not complete the connection.",
    conversationMissing: MISSING_CONVERSATION_TITLE,
    session_store_unavailable: "The recorded session store for this conversation is unavailable.",
    deadline: "The agent did not respond in time.",
  };
  const summary = Object.prototype.hasOwnProperty.call(summaries, code) ? summaries[code] : "The connection to the agent could not be completed.";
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
  if (kind === AUTHORED_CAUSE && message.trim()) return { title: message.trim(), cause: "", actions: [], raw: detailRaw ?? "" };
  if (kind === "client_capacity" || /client_capacity:|Mux client capacity reached before dispatch/.test(raw)) {
    return result("This action could not be sent yet.", "", ["retry"], true);
  }
  if (switching) {
    const cooldown = raw.match(/provider_switch_rate_limited:\s*(\d+)|RateLimited\s*\{\s*retry_after_secs:\s*(\d+)/);
    if (cooldown) {
      const seconds = Number(cooldown[1] ?? cooldown[2]);
      if (Number.isSafeInteger(seconds) && seconds > 0) return {
        ...result("The tab just restarted", `You can switch in ${seconds} s.`, []), raw: `Restart cooldown: ${seconds} seconds`, retryAfterSeconds: seconds,
      };
    }
    if (kind === "provider_switch_in_progress" || /\bprovider_switch_in_progress\b/.test(raw)) {
      return result("The tab is restarting or switching providers", "Wait for it to finish, then try again.", ["retry"]);
    }
    if (kind === "provider_switch_binding_refused" || /\bprovider_switch_binding_refused\b/i.test(raw)) {
      return result("The task binding could not be carried", "The current task attempt could not be verified for this switch. Check the details before switching again.", []);
    }
    if (kind === "provider_switch_binding_missing" || /\bprovider_switch_binding_missing\b/i.test(raw)) {
      return result("The conversation binding is unavailable", "The switch requires a verified session binding. Check the details before switching again.", []);
    }
    if (/\bprovider_switch_superseded\b|runtime transcript binding (?:is not current|changed)/i.test(raw)) {
      return result("The conversation changed before the switch", "Reopen this dialog and try again.", ["retry"]);
    }
    if (/\bprovider_switch_(?:busy|background_work)\b/.test(raw)) {
      return result("The agent still has work running", "Wait for it to finish, or choose Stop and switch.", []);
    }
    if (kind === "provider_switch_auth_timeout" || /\bprovider_switch_auth_timeout\b/.test(raw)) {
      return result("The provider authentication check timed out", "Try switching again.", ["retry"]);
    }
    if (kind === "provider_switch_auth_required" || /\bprovider_switch_auth_required\b/.test(raw)) {
      return result("Sign in to the target provider", "Then try switching again.", ["sign-in", "retry"]);
    }
    if (kind === "provider_switch_auth_unknown" || /\bprovider_switch_auth_unknown\b/.test(raw)) {
      return result("The target authentication could not be verified", "Check the target provider's sign-in status, then retry the switch.", ["retry"]);
    }
    if (kind === "provider_switch_unavailable" || /\bprovider_switch_unavailable\b|Provider not installed:/i.test(raw)) {
      return result(context.providerName ? `${context.providerName} isn't installed on this machine` : "The target provider is unavailable", "Install it, then switch again.", ["check-executable", "retry"]);
    }
    if (kind === "provider_switch_handoff_failed" || /\bprovider_switch_handoff_failed\b/.test(raw)) {
      if (/\bsubmit_unconfirmed\b/.test(raw)) {
        return result(
          "Switched harness, but handoff confirmation timed out",
          "The tab is already on the new harness and the handoff was sent — check the tab instead of switching again.",
          [],
        );
      }
      return result(
        "Switched harness, but the handoff message was not delivered",
        "The tab is already on the new harness — send a message in the tab to continue.",
        [],
      );
    }
    return result("The provider could not be switched", "Try again, or check the details if it keeps happening.", ["retry"]);
  }
  if (kind === "reorder_failed") return result("Could not save the new order", message || "Refresh the workspace and try again.", ["retry"]);
  if (kind === "tab_rename_failed") return result("Could not rename the tab", message || "The previous name was restored. Try again.", ["retry"]);
  if (kind === "tab_close_refused") return result(message || "The close was refused.", "The tab stays open.", []);
  if (kind === "team_close_refused") {
    return {
      title: message || "The close was refused.",
      cause: cause || "The Team stays open.",
      actions: [],
      raw: detailRaw ?? details,
    };
  }
  if (kind === "workspace_close_refused") {
    return {
      title: message || "The close was refused.",
      cause: cause || "The workspace stays open.",
      actions: [],
      raw: detailRaw ?? details,
    };
  }
  const spawn = /spawn|createprocess|executable|shell/i.test(raw);
  // OS codes are interpreted only in spawn errors; e.g. ENOENT elsewhere may mean an attachment.
  const inferred = !code;
  if (kind === "during_turn_switch_incident" || /mid-turn model switch incident/i.test(raw)) {
    const waiting = /unrecognized confirmation is waiting/i.test(raw);
    return result(waiting ? "An unrecognized confirmation is waiting" : "Model switch did not apply",
      waiting ? "The harness is waiting on a confirmation Domios could not recognize. Review the tab's terminal." : "The harness did not confirm the model switch. Review the incident details.", []);
  }
  const startupPrompt = classifyStartupPromptWait(unpacked);
  if (startupPrompt) return result(startupPrompt.title, startupPrompt.cause, ["open-terminal", "retry"]);
  const known = Object.prototype.hasOwnProperty.call(knownNotices, kind) ? knownNotices[kind] : undefined;
  if (known) return result(known[0], known[1], ["retry"]);
  if (kind === "panel_load_failed") return result("This panel could not load", "Its code did not arrive, and the browser keeps that failure until the interface reloads. The rest of Domios is still running.", []);
  if (kind === "frontend_crash") return result("The interface could not render", "The daemon and terminals may still be running. Reload the interface, or leave this location to open safely on this machine.", []);
  if (kind === "plugin_load_failed") return result("The plugin could not load", "This plugin is unavailable. Review the details, then update or reinstall it before trying again.", ["retry"]);
  if (kind === "plugin_reload_failed") return result("The plugin could not reload", "The previous version is still running. Review the details and retry after fixing the plugin.", ["retry"]);
  if (kind === "plugin_removed" || kind === "chat_backend_plugin_removed") return result("This chat's plugin was removed", "Open a new session with an installed harness to continue.", []);
  if (kind === "mesh_partial_failure") return result("Some mesh resources could not be refreshed", "The last known resources remain visible. Refresh the connection before acting on stale results.", ["retry"]);
  if (kind === "close_inventory_unavailable" || inferred && /close (?:inventory|status)/i.test(context.operation ?? "")) {
    return result("The close status could not be checked", "Domios could not check which resources are still open. Retry before closing the workspace or Team.", ["retry"]);
  }
  if (kind === "close_failed" || inferred && /close|closing|still open/i.test(context.operation ?? "")) {
    return result("The workspace or Team could not close", "Some resources may still be open. Review the details and retry to finish closing.", ["retry"]);
  }
  if (kind === "workspace_cwd_missing" || inferred && spawn && /os error (?:267|3)\b|enotdir|cwd.*(?:not found|no such|does not exist)/i.test(raw)) {
    return result("The tab's folder no longer exists", context.cwd
      ? `This tab was started in ${context.cwd}, which is no longer available. Choose its new location to continue.`
      : "The tab's starting folder is no longer available. Choose its new location to continue.", ["choose-folder"]);
  }
  if (["attachment_too_large", "payload_too_large"].includes(kind) || inferred && (status === 413 || /HTTP 413\b/.test(raw))) {
    return result("The attachment is too large", "This file exceeds the attachment limit and could not be sent. Choose a smaller file.", ["choose-smaller-file"]);
  }
  if (["provider_auth_lost", "auth_required", "unauthorized", "signed_out"].includes(kind) || inferred && (status === 401 || /\b(?:unauthorized|authentication required|signed.?out|token expired)\b/i.test(raw))) {
    return result("Sign in to continue", "The harness no longer accepts this session's credentials. Sign in again to restore access.", ["sign-in"]);
  }
  if (["provider_access_lost", "access_denied", "forbidden"].includes(kind) || inferred && (status === 403 || /access denied|permission denied|eacces|eperm|os error (?:5|13)\b/i.test(raw))) {
    return result("Access was denied", "Domios could not access the requested resource. Check its permissions before trying again.", ["check-access", "retry"]);
  }
  if (isPendingRuntimeDeadline(input)) {
    return result("The agent runtime is taking longer than usual", "The runtime response is still pending.", [], true);
  }
  const notInstalled = parseProviderNotInstalled(raw);
  if (notInstalled) {
    return result(
      `${notInstalled.displayName} isn't installed`,
      notInstalled.installCommand
        ? `Install ${notInstalled.displayName} to start this agent, then retry.`
        : `Install ${notInstalled.displayName} on this machine, then retry.`,
      ["check-executable", "retry"],
    );
  }
  if (kind === "executable_missing" || inferred && spawn && /enoent|os error 2\b|executable.*(?:not found|missing)/i.test(raw)) {
    return result("The program could not be found", "The shell or agent program is unavailable. Check that it is installed and its path is correct.", ["check-executable", "retry"]);
  }
  const runtime = inferred ? runtimeFailures.find(([pattern]) => pattern.test(raw)) : undefined;
  if (isSessionStoreUnavailable(input)) {
    return result(
      "The recorded session store is unavailable",
      "History is shown read-only. Restore the expected store location, then retry to resume this session.",
      ["retry"],
    );
  }
  // The start-new-conversation action already says what to do, so no cause repeats it.
  if (isMissingRuntimeConversation(input)) return result(MISSING_CONVERSATION_TITLE, "", ["start-new-conversation"]);
  if (runtime) return result(runtime[1], runtime[2], ["retry"]);
  if (kind === "spawn_failed" || inferred && spawn) {
    return result("The tab could not start", "Domios could not start the shell or agent. Check its program and starting folder, then try again.", ["retry"]);
  }
  if (kind === "chat_backend_inbound_plain_text_required_before_admission" || /\bchat_backend_inbound_plain_text_required_before_admission\b/.test(raw)) {
    return result("This harness accepts plain text only", "Remove attachments before sending, or update the harness to support attachments.", []);
  }
  return result(`Something went wrong while ${context.operation ?? "completing this operation"}`,
    "The operation could not finish. Review the details before trying again.", ["retry"]);
}
