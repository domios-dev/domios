export type ModelCommandAction = "switched" | "kept";

export interface ModelCommandEvent {
  action: ModelCommandAction;
  model?: string;
}

const MODEL_COMMAND_ECHO_RE =
  /^\s*<command-name>\s*\/model\s*<\/command-name>\s*<command-message>\s*model\s*<\/command-message>(?:\s*<command-args>[^<>]*<\/command-args>)?\s*$/i;
const STDOUT_OPEN = "<local-command-stdout>";
const STDOUT_CLOSE = "</local-command-stdout>";
const ANSI_CSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

function unwrapStdout(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(STDOUT_OPEN) || !trimmed.endsWith(STDOUT_CLOSE)) return null;
  const inner = trimmed.slice(STDOUT_OPEN.length, trimmed.length - STDOUT_CLOSE.length);
  if (inner.includes(STDOUT_CLOSE)) return null;
  return inner.replace(ANSI_CSI_RE, "").trim();
}

function cleanLabel(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

function extractTargetLabel(rest: string): string | undefined {
  const trimmed = rest.trim();
  const backtick = /^(`+)([^`\r\n]+?)\1/.exec(trimmed);
  if (backtick) return cleanLabel(backtick[2]);
  const bare = trimmed.split(
    /\s+(?:for this session only\b|and saved as your default\b|with\b|·)/i,
  )[0];
  return cleanLabel(bare ?? "");
}

export function isModelCommandEcho(text: string): boolean {
  return MODEL_COMMAND_ECHO_RE.test(text);
}

export function parseModelCommandStdout(text: string): ModelCommandEvent | null {
  const stdout = unwrapStdout(text);
  if (!stdout) return null;
  const setMatch = /^Set model to\s+(.+)$/i.exec(stdout);
  if (setMatch) {
    const model = extractTargetLabel(setMatch[1]);
    return model ? { action: "switched", model } : null;
  }
  const keptMatch = /^Kept model as\s+(.+)$/i.exec(stdout);
  if (keptMatch) {
    const model = extractTargetLabel(keptMatch[1]);
    return model ? { action: "kept", model } : null;
  }
  if (/^Kept the workspace[’']s current model$/i.test(stdout) || /^Kept the model\b/i.test(stdout)) {
    return { action: "kept" };
  }
  return null;
}

export function modelSwitchBlock(
  event: ModelCommandEvent,
): { kind: string; data: Record<string, unknown> } {
  return {
    kind: "text",
    data: {
      text: "",
      subtype: "model_switch",
      action: event.action,
      ...(event.model ? { model: event.model } : {}),
    },
  };
}

export function modelCommandEchoBlock(): { kind: string; data: Record<string, unknown> } {
  return {
    kind: "text",
    data: {
      text: "",
      subtype: "model_switch_command",
    },
  };
}
