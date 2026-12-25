import { hasExitedChatRecipient, tabActivity } from "../../lib/tabActivity";
import { activeBootFailureReason, tabLaunched } from "../../lib/tabFailure";
import { runtimeResponseDeadlinePending } from "../../lib/agentRuntimeState";
import type { ExpectedChatRecipient, Tab } from "../../lib/types";
import type { ChatBodyView } from "./chatBodyVisibility";
import { describeError, type ErrorDescription } from "../../lib/describeError";
import { t } from "../../i18n";

export function composerSendPolicy(tab: Partial<Tab> | null | undefined) {
  const exited = hasExitedChatRecipient(tab) ? tab?.exited_chat_recipient : undefined;
  const stopped = tab?.backing?.kind === "pty" && !tab.agent_type && !exited
    && Boolean(tab.prior_session_binding_nonces?.length);
  const recipient: ExpectedChatRecipient | undefined = exited
    ? { provider_id: exited.provider_id, binding_nonce: exited.nonce, session_id: exited.session_id }
    : tab?.agent_type && tab.backing?.kind !== "chat_backend" && (tab.session_binding_nonce || tab.agent_session_id)
      ? { provider_id: tab.agent_type, binding_nonce: tab.session_binding_nonce ?? null, session_id: tab.agent_session_id ?? null }
      : undefined;
  return {
    allowed: Boolean(tab) && !stopped,
    recipient,
  };
}

function isTerminalStartupPromptKind(kind: Tab["pending_prompt_kind"]): boolean {
  return kind === "provider" || kind === "directory_trust" || kind === "manual_update";
}

export function chatSetupView(tab: Partial<Tab> | null | undefined, chatSessionAttached = false): ChatBodyView {
  if (hasExitedChatRecipient(tab) && !tab?.agent_booting) return { kind: "exited" };
  const launched = tabLaunched(tab);
  if (tab?.boot_stage === "spawn_failed" && !launched) return { kind: "launch_failed", reason: activeBootFailureReason(tab) };
  const currentLaunchBound = Boolean(tab?.agent_session_id?.trim() && tab.session_binding_nonce
    && tab.reported_session_binding_nonce === tab.session_binding_nonce);
  if (tab?.boot_stage !== "spawn_failed" && tab?.boot_stage !== "awaiting_owner_prompt"
    && tab?.backing?.kind === "pty" && tab.pty_id && !tab.frozen && !currentLaunchBound
    && isTerminalStartupPromptKind(tab.pending_prompt_kind) && tab.pending_prompt) return { kind: "terminal_prompt" };
  if (tab?.boot_stage !== "spawn_failed" && !chatSessionAttached && runtimeResponseDeadlinePending(tab?.agent_runtime_state, activeBootFailureReason(tab))) return { kind: "starting", label: t("Starting…") };
  if (chatSessionAttached) return { kind: "none" };
  const activity = tabActivity(tab);
  // A launched session's failure docks in the status row; the body stays its transcript.
  if (activity.kind === "failed" && launched) return { kind: "none" };
  if (activity.kind === "failed" && !tab?.agent_booting) return { kind: "launch_failed", reason: activeBootFailureReason(tab) ?? tab?.agent_runtime_state?.reason ?? null };
  return activity.launching || activity.kind === "failed"
    ? { kind: "starting", label: activity.label }
    : { kind: "none" };
}

export function chatLaunchFailureDescription(tab: Partial<Tab> | null | undefined, reason: string | null): ErrorDescription | undefined {
  if (tab?.boot_stage !== "spawn_failed" || tab.backing?.kind === "chat_backend") return undefined;
  const description = describeError(reason);
  const terminalPrompt = isTerminalStartupPromptKind(tab.pending_prompt_kind) && Boolean(tab.pending_prompt);
  const prompt = terminalPrompt ? tab.pending_prompt?.question?.trim() || null : null;
  const liveQuestion = Boolean(tab.pty_id) && tab.agent_state?.state === "question" && tab.agent_state.subtype !== "rate_limit";
  const authQuestion = liveQuestion && tab.agent_state?.subtype === "auth";
  const awaitingTerminalAnswer = terminalPrompt || liveQuestion || description.actions.includes("open-terminal");
  if (awaitingTerminalAnswer) {
    const actions = description.actions.includes("open-terminal")
      ? description.actions
      : (["open-terminal", ...description.actions] as ErrorDescription["actions"]);
    const title = authQuestion
      ? t("Sign-in needed in the terminal")
      : description.actions.includes("open-terminal")
        ? description.title
        : t("Waiting for an answer in the terminal");
    const cause = prompt
      || (description.actions.includes("open-terminal")
        ? description.cause
        : authQuestion
          ? "The agent is waiting for sign-in in its terminal. Open the terminal to continue."
          : "The agent is waiting for an answer in its terminal. Open the terminal to answer it.");
    return { ...description, pending: false, title, cause, actions };
  }
  return { ...description, pending: false, title: t("Launch failed"),
    cause: description.pending ? "The agent could not finish starting. Open its terminal to check for a prompt or more details." : description.cause };
}

export function heldMessagesForLaunch(sends: readonly { dismissed?: boolean; status?: { state: string } }[]): number {
  return sends.filter(send => !send.dismissed && send.status?.state === "held").length;
}
