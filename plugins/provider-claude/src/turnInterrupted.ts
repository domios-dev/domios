import type { ClaudeContentBlock } from "./session";

const TURN_INTERRUPTED_RE = /^\[Request interrupted by user(?:[ \t]+for[ \t]+([A-Za-z0-9](?:[A-Za-z0-9 _-]{0,46}[A-Za-z0-9_-])?))?\]$/;

export interface TurnInterruptedEvent {
  reason?: string;
}

export interface ArrayInterruptionSplit {
  standalone?: TurnInterruptedEvent;
  trailing?: TurnInterruptedEvent;
  skipIndex?: number;
}

export function parseTurnInterruptedText(text: string): TurnInterruptedEvent | null {
  const match = TURN_INTERRUPTED_RE.exec(text.trim());
  if (!match) return null;
  const reason = match[1];
  return reason ? { reason } : {};
}

export function turnInterruptedBlock(
  event: TurnInterruptedEvent,
): { kind: string; data: Record<string, unknown> } {
  return {
    kind: "text",
    data: {
      text: "",
      subtype: "turn_interrupted",
      ...(event.reason ? { reason: event.reason } : {}),
    },
  };
}

export function inspectUserContentArrayForInterruption(
  content: readonly ClaudeContentBlock[],
): ArrayInterruptionSplit {
  const nonEmptyTextIndices: number[] = [];
  let hasNonText = false;
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (!block || typeof block.type !== "string") continue;
    if (block.type === "text") {
      if (typeof block.text === "string" && block.text.trim()) {
        nonEmptyTextIndices.push(i);
      }
    } else {
      hasNonText = true;
    }
  }
  if (nonEmptyTextIndices.length !== 1) return {};
  const index = nonEmptyTextIndices[0];
  const parsed = parseTurnInterruptedText(content[index]?.text ?? "");
  if (!parsed) return {};
  if (!hasNonText) return { standalone: parsed };
  return { trailing: parsed, skipIndex: index };
}
