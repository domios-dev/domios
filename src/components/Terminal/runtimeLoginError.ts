import { msg } from "../../i18n";

const GENERIC = "Sign-in failed. Try again.";
const NOTIFY = "Phone notification unavailable. Check your notification channels.";

function reasonText(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as Record<string, unknown>;
  if (typeof record.body === "string") {
    try {
      const parsed = JSON.parse(record.body) as { error?: { message?: unknown }; message?: unknown };
      const message = parsed?.error?.message ?? parsed?.message;
      if (typeof message === "string") return message;
    } catch {
      return record.body;
    }
  }
  return typeof record.message === "string" && !("status" in record) ? record.message : undefined;
}

/** The daemon's sign-in refusal is already a safe, user-facing reason; transport noise falls back to the generic text. */
export function runtimeLoginErrorMessage(error: unknown, action?: string): string {
  if (action === "notify") return NOTIFY;
  const reason = reasonText(error)?.replace(/^(?:.*?→\s*)?HTTP\s+\d+\s*:\s*/i, "").replace(/\s+/g, " ").trim();
  if (action === "code" && reason && /expired|binding|belongs to|changed|no pending|not pending|not available|no longer current|ended|stale/i.test(reason)) return msg("This code belongs to an ended sign-in. Start again.");
  if (reason && /Provider sign-in stopped|Sign-in timed out/i.test(reason)) return msg("We couldn't sign you in. Start again.");
  if (!reason || reason.startsWith("<") || reason.startsWith("{") || reason.length > 400) return GENERIC;
  return reason;
}
