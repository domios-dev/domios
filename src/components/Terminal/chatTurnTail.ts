import { hasRetryableProviderErrorRemediation } from "@codeterm/chat-core";
import type { EnrichedChatEntry } from "./chatEnrichment";
import { sendTrackedChatMessage, type ChatSendStatus } from "./chatSendStatus";

export function latestFailedToolCallId(entries: readonly EnrichedChatEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const msg = entries[i]?.msg;
    if (msg?.type === "tool_call" && msg.toolError === true) {
      return msg.id;
    }
  }
  return null;
}

export function latestTurnStopNoticeId(entries: readonly EnrichedChatEntry[]): string | null {
  let stopNotice: string | null = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const msg = entries[i]?.msg;
    if (!msg) continue;
    if (msg.type === "system" || msg.type === "status") {
      if (msg.systemSubtype === "model_unavailable") return null;
      if (msg.systemSubtype === "turn_stop_reason" || msg.systemSubtype === "recovery_stopped") stopNotice ??= msg.id;
      if (msg.systemSubtype === "api_error" && hasRetryableProviderErrorRemediation(msg.toolInput)) {
        stopNotice ??= msg.id;
      }
    }
    if (msg.type === "user" || msg.type === "assistant" || msg.type === "thinking" || msg.type === "tool_call") {
      break;
    }
  }
  return stopNotice;
}

export function submitTurnContinuation(
  tabId: string,
  followSentMessage: () => void,
  addOptimistic: (content: string) => string,
  observeChatSendStatus: (status: ChatSendStatus) => void,
  showComposerError: (message: string) => void,
): void {
  submitUserText(tabId, "Continue", followSentMessage, addOptimistic, observeChatSendStatus, showComposerError);
}

/** A send the owner asked for with one explicit click. */
export function submitUserText(
  tabId: string,
  text: string,
  followSentMessage: () => void,
  addOptimistic: (content: string) => string,
  observeChatSendStatus: (status: ChatSendStatus) => void,
  showComposerError: (message: string) => void,
): void {
  followSentMessage();
  const messageId = addOptimistic(text);
  void sendTrackedChatMessage(tabId, messageId, text)
    .then(observeChatSendStatus)
    .catch((error: unknown) => showComposerError(error instanceof Error ? error.message : String(error)));
}
