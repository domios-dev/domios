import { TransportError } from "./transportClient";
import type { NotificationPromptIdentity, PendingPrompt, PromptOption, Tab } from "./types";
import { msg, t } from "../i18n";

export function manualPendingPrompt(tab: Pick<Tab, "pending_prompt" | "pending_prompt_kind" | "auto_approve" | "permission_auto_confirm" | "remote_peer_id"> | null | undefined): PendingPrompt | null {
  return !tab?.remote_peer_id && tab?.pending_prompt_kind === "automatic_permission" && (tab.auto_approve || tab.permission_auto_confirm)
    ? null : tab?.pending_prompt ?? null;
}

export function liveRuntimePrompt(tab: Pick<Tab, "backing" | "pending_prompt" | "pending_prompt_kind"> | null | undefined): PendingPrompt | null {
  return tab?.backing?.kind === "chat_backend" && tab.pending_prompt?.request_id != null
    && (tab.pending_prompt_kind === "structured" || tab.pending_prompt_kind === "permission")
    ? tab.pending_prompt : null;
}

export function answerablePrompt<T>(
  descriptor: { supports_prompt_answers?: boolean } | null | undefined,
  prompt: T | null,
): T | null {
  return descriptor?.supports_prompt_answers === true ? prompt : null;
}

export function promptMessagePart(
  descriptor: { supports_prompt_answers?: boolean; supports_structured_prompts?: boolean } | null | undefined,
  prompt: PendingPrompt | null,
  answeredQuestion: string | null = null,
  runtimePrompt: PendingPrompt | null = null,
) {
  const pending = descriptor?.supports_structured_prompts || prompt?.question !== answeredQuestion ? prompt : null;
  const answerable = runtimePrompt ?? answerablePrompt(descriptor, pending);
  return answerable ? { kind: "prompt" as const, id: "pending-prompt:" + JSON.stringify(answerable), prompt: answerable } : null;
}

export function isFreeTextPromptOption(option: PromptOption): boolean {
  return /^(?:\(?\s*)?(?:other|custom|none of (?:the above|these)|type (?:your own|something(?: else)?)|write your own|enter (?:your own|custom|text)|free[\s-]?text|something else)/i.test(option.label.trim());
}

function promptRefusal(error: unknown): string | null {
  if (!(error instanceof TransportError)) return null;
  try {
    const reason = (JSON.parse(error.body) as { reason?: unknown } | null)?.reason;
    return typeof reason === "string" ? reason : null;
  } catch {
    return null;
  }
}

/** The host proved that this exact question no longer takes an answer. */
export function isPromptClosed(error: unknown): boolean {
  return promptRefusal(error) === "stale_prompt";
}

const PROMPT_REFUSALS: Readonly<Record<string, string>> = {
  stale_prompt: msg("This question is already closed, so your answer was not used. Send a message if you want to add something."),
  prompt_not_on_screen: msg("The agent no longer shows this question. Open its terminal to see what it needs."),
  no_pty: msg("This agent is not running, so it cannot take the answer. Start it again, then send a message."),
  invalid_option: msg("The agent does not accept this answer. Choose one of the options."),
};

export function promptRefusalText(reason: string): string | null {
  const refusal = PROMPT_REFUSALS[reason];
  return refusal ? t(refusal) : null;
}

export function promptAnswerError(error: unknown): string {
  const known = promptRefusalText(promptRefusal(error) ?? "");
  if (known) return known;
  if (!(error instanceof TransportError)) return error instanceof Error ? error.message : String(error);
  // The host says in plain words who may answer; anything else is a code the person cannot use.
  const words = error.status === 403 || error.status === 409 ? error.body.trim() : "";
  return words && !/^[[{<]/.test(words) ? words : t("Your answer did not reach the agent. Try again.");
}

/** A typed answer is always fenced to the prompt the owner saw. */
export function promptTextResponseArgs(tabId: string, text: string, prompt: PendingPrompt, kind: NotificationPromptIdentity["kind"]) {
  return {
    tabId, text,
    identity: {
      kind,
      options: prompt.options.map((option) => ({ ...option })),
      ...(prompt.request_id != null ? { request_id: prompt.request_id } : {}),
    },
  };
}

export function promptResponseArgs(tabId: string, value: string, prompt: PendingPrompt | null, kind: NotificationPromptIdentity["kind"] = "structured") {
  return {
    tabId, value,
    ...(prompt && (kind === "provider" || prompt.request_id != null) ? {
      identity: {
        kind,
        options: prompt.options.map((option) => ({ ...option })),
        ...(prompt.request_id != null ? { request_id: prompt.request_id } : {}),
      },
    } : {}),
  };
}
