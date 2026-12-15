import { extractMsgSessionId } from "./messages.mjs";
import { makeRpcNotification, redactText } from "./protocol.mjs";

const MAX_SUGGESTION_CHARS = 512;

export function classifyPromptSuggestionMessage(msg, threadId, secrets = []) {
  if (!msg || typeof msg !== "object" || msg.type !== "prompt_suggestion") {
    return null;
  }
  const msgSessionId = extractMsgSessionId(msg);
  if (!threadId || msgSessionId !== threadId) {
    return { kind: "rejected_foreign" };
  }
  if (typeof msg.suggestion !== "string") {
    return { kind: "rejected_empty" };
  }
  const trimmed = redactText(msg.suggestion, secrets).trim();
  if (!trimmed) {
    return { kind: "rejected_empty" };
  }
  const uuid = typeof msg.uuid === "string" && msg.uuid.trim() ? msg.uuid.trim() : null;
  return {
    kind: "accepted",
    suggestion: trimmed.slice(0, MAX_SUGGESTION_CHARS),
    uuid,
  };
}

export function extractPromptSuggestionMessage(msg, threadId, secrets = []) {
  const classified = classifyPromptSuggestionMessage(msg, threadId, secrets);
  if (classified?.kind !== "accepted") return null;
  return { suggestion: classified.suggestion, uuid: classified.uuid };
}

export function emitSuggestionDiagnostic(emit, enabled, payload) {
  if (!enabled) return;
  emit(makeRpcNotification("prompt/suggestionDiagnostic", payload));
}
