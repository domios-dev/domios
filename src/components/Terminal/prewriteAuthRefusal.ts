const PREWRITE_AUTH_PREFIX = "runtime_auth_refused:";
const AUTH_AUTHORITY_BLOCKED = "auth_authority_blocked";
const DEFAULT_AUTH_BLOCKED_MESSAGE =
  "Message was not sent because account access is currently blocked.";

function extractErrorText(reason: unknown): string {
  if (typeof reason === "string") return reason;
  if (reason instanceof Error) return reason.message;
  if (reason && typeof reason === "object" && "message" in reason && typeof reason.message === "string") {
    return reason.message;
  }
  return "";
}

/** Proven zero-write auth/scope refusal emitted before any frame reached the runtime. */
export function isProvenPrewriteAuthRefusal(reason: unknown): boolean {
  const message = extractErrorText(reason);
  if (!message || message.includes("admission_unknown:")) return false;
  return message.includes(PREWRITE_AUTH_PREFIX) || message.includes(AUTH_AUTHORITY_BLOCKED);
}

/** Extracts the real provider/host refusal detail for display beside the composer. */
export function formatPrewriteAuthRefusal(reason: unknown): string {
  const message = extractErrorText(reason).trim();
  const prefixIndex = message.indexOf(PREWRITE_AUTH_PREFIX);
  if (prefixIndex >= 0) {
    const detail = message.slice(prefixIndex + PREWRITE_AUTH_PREFIX.length).trim();
    if (detail) return detail;
  }
  if (message.includes(AUTH_AUTHORITY_BLOCKED)) {
    return DEFAULT_AUTH_BLOCKED_MESSAGE;
  }
  return message || DEFAULT_AUTH_BLOCKED_MESSAGE;
}
