import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { t } from "@codeterm/chat-core";

export interface TurnInterruptedMarker {
  kind: "inline_marker";
  accessibleName: "Turn interrupted";
  label: string;
  reason?: string;
}

function cleanReason(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

export function turnInterruptedReason(toolInput: unknown): string | undefined {
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return undefined;
  return cleanReason((toolInput as { reason?: unknown }).reason);
}

export function resolveTurnInterruptedMarker(
  message: Pick<NormalizedChatMessage, "type" | "systemSubtype" | "toolInput">,
): TurnInterruptedMarker | null {
  if (message.type !== "system") return null;
  if (message.systemSubtype !== "turn_interrupted" && message.systemSubtype !== "turn_aborted") return null;
  const reason = turnInterruptedReason(message.toolInput);
  return {
    kind: "inline_marker",
    accessibleName: "Turn interrupted",
    label: reason ? t("Interrupted · {reason}", { reason }) : t("Interrupted"),
    ...(reason ? { reason } : {}),
  };
}
