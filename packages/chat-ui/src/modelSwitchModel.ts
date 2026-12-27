import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { t } from "@codeterm/chat-core";

export type ModelSwitchAction = "switched" | "kept";

export interface ModelSwitchMarker {
  kind: "inline_marker";
  accessibleName: string;
  label: string;
  action: ModelSwitchAction;
  model?: string;
}

function cleanToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

export function resolveModelSwitchMarker(
  message: Pick<NormalizedChatMessage, "type" | "systemSubtype" | "toolInput">,
): ModelSwitchMarker | null {
  if (message.type !== "system" || message.systemSubtype !== "model_switch") return null;
  const input = message.toolInput && typeof message.toolInput === "object" && !Array.isArray(message.toolInput)
    ? (message.toolInput as { action?: unknown; model?: unknown })
    : undefined;
  const action: ModelSwitchAction = cleanToken(input?.action) === "kept" ? "kept" : "switched";
  const model = cleanToken(input?.model);
  const label = action === "kept"
    ? (model ? t("Model kept: {model}", { model }) : t("Model kept"))
    : (model ? t("Model → {model}", { model }) : t("Model switched"));
  return {
    kind: "inline_marker",
    accessibleName: label,
    label,
    action,
    ...(model ? { model } : {}),
  };
}
