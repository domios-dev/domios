import { msg, t } from "@codeterm/chat-core";

/** Human copy for why an agent turn stopped. Raw runtime reasons (from any provider or chat-backend plugin)
 *  map to a short title and what the person can do next; unknown reasons keep their own text. */
export interface TurnStopCopy {
  title: string;
  hint?: string;
  /** The raw reason, shown under "Details" when the title replaced it. */
  detail?: string;
  continuable: boolean;
}

export const NO_REASON_TURN_FAILED = msg("Turn failed — runtime gave no reason");
export const NO_REASON_RESPONSE_INTERRUPTED = msg("Response interrupted — runtime gave no reason");

const RESPONSE_INTERRUPTED = /^response (?:was )?interrupted(?:\s*[:—\-]\s*(.+)|\s*\(([^)]+)\))?\.?$/i;

const KNOWN: { test: RegExp; title: string; hint: string; continuable: boolean }[] = [
  { test: /token budget exhausted/i, title: msg("Token budget for this turn used up"), hint: msg("Continue to give it a fresh budget, or start a new message. The per-turn budget is in the agent's profile under Settings › Plugins."), continuable: true },
  { test: /turn budget exhausted|max_turn_requests/i, title: msg("Step limit for this turn reached"), hint: msg("Continue to let it keep going, or send a new message."), continuable: true },
  { test: /deadline budget exhausted|deadline exceeded/i, title: msg("Time limit for this turn reached"), hint: msg("Continue to resume, or send a new message."), continuable: true },
  { test: /context window|context length|context_length_exceeded/i, title: msg("Conversation is too long for the model"), hint: msg("Run /compact to shorten it, or start a new session."), continuable: false },
  { test: /compaction/i, title: msg("Couldn't shorten the conversation"), hint: msg("Try /compact again, or start a new session."), continuable: false },
  { test: /^max_tokens$/i, title: msg("Stopped at output limit"), hint: msg("Continue to let it finish."), continuable: true },
];

const HOST_WRAPPER_PREFIX = /^(?:Turn completion (?:reply|stream) failed:\s*|Provider refused:\s*|Provider operation failed:\s*|Error:\s*)+/i;
const GENERIC_REASONLESS_CODES = new Set([
  "",
  "error",
  "failed",
  "unknown",
  "interrupted",
  "provider_refused",
  "turn_failed",
  "runtime_error",
  "api_error",
  "hook_failed",
]);
const RETRY_SCHEDULE_SUFFIX = /(?:\s*;\s*|\s*\()retrying\s+\d+(?:\s*\/\s*\d+)?(?:\s+in\s+\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds?|m|min|mins|minutes?))?\)?\.?$/i;

function matchResponseInterrupted(source: string): { trailing?: string } | null {
  const match = RESPONSE_INTERRUPTED.exec(source.trim());
  if (!match) return null;
  const trailing = (match[1] ?? match[2] ?? "").trim();
  return trailing ? { trailing } : {};
}

export function unwrapRuntimeFailureText(raw: string | undefined): string {
  return (raw ?? "").trim().replace(HOST_WRAPPER_PREFIX, "").trim();
}

export function extractRuntimeFailureReason(
  raw: string | undefined,
  stopReason?: string,
  structuredReason?: string,
): string {
  const structured = unwrapRuntimeFailureText(structuredReason);
  if (structured && !GENERIC_REASONLESS_CODES.has(structured.toLowerCase())) return structured;
  const text = unwrapRuntimeFailureText(raw);
  if (text && !GENERIC_REASONLESS_CODES.has(text.toLowerCase())) return text;
  const code = (stopReason ?? "").trim();
  if (code && !GENERIC_REASONLESS_CODES.has(code.toLowerCase())) return code;
  return "";
}

export function normalizeRuntimeFailureReason(
  raw: string | undefined,
  stopReason?: string,
  structuredReason?: string,
): string {
  const extracted = extractRuntimeFailureReason(raw, stopReason, structuredReason);
  const withoutRetry = extracted
    .replace(RETRY_SCHEDULE_SUFFIX, "")
    .replace(/\s+/g, " ")
    .replace(/\.+$/, "")
    .trim();
  if (!withoutRetry) {
    const code = (stopReason ?? "").trim().toLowerCase() || "unknown";
    return `__no_reason__:${code}`;
  }
  const interrupted = matchResponseInterrupted(withoutRetry);
  if (interrupted) {
    return interrupted.trailing
      ? t("response interrupted: {lowerCase}", { lowerCase: interrupted.trailing.toLowerCase() })
      : "__no_reason__:interrupted";
  }
  return withoutRetry.toLowerCase();
}

export function describeTurnStop(
  raw: string | undefined,
  stopReason?: string,
  structuredReason?: string,
): TurnStopCopy {
  const rawTrimmed = (raw ?? "").replace(/^Error:\s*/i, "").trim();
  const text = extractRuntimeFailureReason(raw, stopReason, structuredReason);
  if (stopReason === "refusal") {
    const detail = text && text !== "refusal" && text !== "Agent refused this request" ? text : undefined;
    return { title: t("Agent refused this request"), ...(detail ? { detail } : {}), continuable: false };
  }
  for (const source of [text, rawTrimmed]) {
    if (!source) continue;
    const interrupted = matchResponseInterrupted(source);
    if (interrupted) {
      return interrupted.trailing
        ? { title: t("Response was interrupted"), hint: t("Continue to try again."), detail: interrupted.trailing, continuable: true }
        : { title: t(NO_REASON_RESPONSE_INTERRUPTED), hint: t("Continue to try again."), continuable: true };
    }
  }
  for (const source of [stopReason ?? "", text, rawTrimmed]) {
    const known = source && KNOWN.find((entry) => entry.test.test(source));
    if (known) {
      const detail = rawTrimmed && rawTrimmed !== known.title ? rawTrimmed : undefined;
      return { title: t(known.title), hint: t(known.hint), detail, continuable: known.continuable };
    }
  }
  if (text) {
    const detail = rawTrimmed && rawTrimmed !== text && unwrapRuntimeFailureText(rawTrimmed) !== text ? rawTrimmed : undefined;
    return { title: text, ...(detail ? { detail } : {}), continuable: false };
  }
  if (stopReason === "interrupted") {
    return { title: t(NO_REASON_RESPONSE_INTERRUPTED), hint: t("Continue to try again."), continuable: true };
  }
  return { title: t(NO_REASON_TURN_FAILED), continuable: false };
}

const OWNER_STOP = /\b(?:cancell?ed|stopped|interrupted) by (?:the )?(?:owner|user)\b|^(?:user|owner)[_ ](?:cancell?ed|interrupt(?:ed)?|stop(?:ped)?)$/i;

/** True when the turn ended because the person pressed Stop: their own action, not a fault to warn about. */
export function isOwnerTurnStop(raw: string | undefined, stopReason?: string): boolean {
  const text = (raw ?? "").replace(/^Error:\s*/i, "").trim();
  return OWNER_STOP.test(stopReason ?? "") || OWNER_STOP.test(text);
}

/** True when a stop reason only says the response broke off, which a Stop press also produces. */
export function isInterruptedTurnStop(raw: string | undefined, stopReason?: string): boolean {
  const text = (raw ?? "").replace(/^Error:\s*/i, "").trim();
  const matched = text ? matchResponseInterrupted(text) : null;
  if (matched) return !matched.trailing;
  const extracted = extractRuntimeFailureReason(raw, stopReason);
  return !extracted && stopReason === "interrupted";
}

/** True when an assistant row is only a runtime stop reason (older plugins wrote "Error: …" as prose). */
export function isBareTurnError(content: string): boolean {
  const text = content.trim();
  const body = text.replace(/^Error:\s*/i, "").trim();
  return /^Error:\s/.test(text) && text.length < 240 && !text.includes("\n")
    && (RESPONSE_INTERRUPTED.test(body) || KNOWN.some((entry) => entry.test.test(body)));
}

type StopRow = { id: string; type: string; content: string; systemSubtype?: string; toolInput?: unknown };

function stopReasonOf(row: StopRow): { raw: string; reason?: string } | null {
  if ((row.type === "system" || row.type === "status") && row.systemSubtype === "turn_stop_reason") {
    const reason = row.toolInput && typeof row.toolInput === "object" && "stopReason" in row.toolInput
      ? (row.toolInput as { stopReason?: unknown }).stopReason : undefined;
    return { raw: row.content, reason: typeof reason === "string" ? reason : undefined };
  }
  if (row.type === "assistant" && isBareTurnError(row.content)) return { raw: row.content };
  return null;
}

/** "Response was interrupted" rows that only echo a Stop the person pressed: the runtime reports the cancel and
 *  then the broken-off response. Only stop rows next to the owner's stop (system rows between are fine) count. */
export function ownerStopEchoIds(rows: readonly StopRow[]): Set<string> {
  const echoes = new Set<string>();
  rows.forEach((row, index) => {
    const stop = stopReasonOf(row);
    if (!stop || !isOwnerTurnStop(stop.raw, stop.reason)) return;
    for (const step of [-1, 1]) {
      for (let at = index + step; at >= 0 && at < rows.length; at += step) {
        const near = rows[at]!;
        const nearStop = stopReasonOf(near);
        if (nearStop && isInterruptedTurnStop(nearStop.raw, nearStop.reason)) echoes.add(near.id);
        else if (!nearStop && near.type !== "system") break;
      }
    }
  });
  return echoes;
}
