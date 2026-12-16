import { parseMissingFolderFailure } from "../../lib/describeError";
import type { ExpectedChatRecipient } from "../../lib/types";
import { isProvenPrewriteAuthRefusal } from "./prewriteAuthRefusal";
import { isTranscriptionFailure } from "./voice/TranscriberSetupAction";

/** Maximum automatic resend attempts per message bubble before showing a failure and manual Retry. */
export const MAX_AUTO_RESEND_ATTEMPTS = 2;

/** Bounded delays before each automatic resend attempt. */
export const AUTO_RESEND_DELAYS_MS: readonly number[] = [500, 1_500];

/** Freshness bound from the last send/retry attempt; older failures surface manually instead of firing late. */
export const AUTO_RESEND_WINDOW_MS = 30_000;

export function autoResendDelayMs(attemptIndex: number): number {
  const index = Math.max(0, Math.min(attemptIndex, AUTO_RESEND_DELAYS_MS.length - 1));
  return AUTO_RESEND_DELAYS_MS[index] ?? 1_500;
}

const NON_AUTO_RESENDABLE_SUBSTRINGS = [
  "withdrawn_unread",
  "user_cancelled_queued_send",
  "cancelled_before_write",
  "launch_degraded_before_write",
  "runtime_rejected_before_write:",
  "expired_not_delivered",
  "wake_deadline_exceeded",
  "concierge_read_only",
  "plan_limit_locked",
  "payload_too_large",
  "reserved_client_token",
  "tab_not_reachable_on_peer",
  "admission_unknown:",
  "user correlation token exceeds metadata bound",
  "user send capacity: 32 unsettled admissions",
  "user admission sequence exhausted",
  "user token retention capacity reached",
  "user original exceeds 4 MiB storage bound",
  "The message recipient changed while preparing the message.",
  "Context compaction must use the runtime compact control action",
  "chat_backend_inbound_plain_text_required_before_admission",
  "Image was not sent:",
  "Attachment was not sent:",
  "Recovered chat is read-only",
  "No message was sent because",
] as const;

const TRANSIENT_NON_DELIVERY_PATTERNS = [
  "launch_ended_before_write",
  "chat_backend_recipient_changed_before_write",
  "chat_backend_unavailable",
  "runtime_preflight_before_write:",
  "pty_unavailable",
  "tab_busy_refused",
  "No admission was recorded for the failed send request",
] as const;

/** True only for proven zero-write, non-permanent failures that are safe to retry automatically. */
export function isAutoResendableError(reason: string | null | undefined): boolean {
  const text = typeof reason === "string" ? reason.trim() : "";
  if (!text) return false;
  if (isProvenPrewriteAuthRefusal(text) || parseMissingFolderFailure(text) || isTranscriptionFailure(text)) {
    return false;
  }
  if (NON_AUTO_RESENDABLE_SUBSTRINGS.some((marker) => text.includes(marker))) {
    return false;
  }
  return TRANSIENT_NON_DELIVERY_PATTERNS.some((marker) => text.includes(marker));
}

export interface AutoResendRecipientTarget {
  expectedRecipient?: ExpectedChatRecipient;
}

/** Refreshes a rotated launch nonce on the same provider and session; refuses automatic resend across a switch or /clear. */
export function resolveAutoResendTarget(
  send: { target?: AutoResendRecipientTarget },
  currentRecipient: ExpectedChatRecipient | undefined,
): { allowed: true; target: AutoResendRecipientTarget | undefined } | { allowed: false } {
  const expected = send.target?.expectedRecipient;
  if (!expected) return { allowed: true, target: send.target };
  if (!currentRecipient) return { allowed: false };
  if (currentRecipient.provider_id !== expected.provider_id) return { allowed: false };
  if (expected.session_id) {
    if (!currentRecipient.session_id || currentRecipient.session_id !== expected.session_id) {
      return { allowed: false };
    }
  } else if (currentRecipient.session_id) {
    if (!expected.binding_nonce || currentRecipient.binding_nonce !== expected.binding_nonce) {
      return { allowed: false };
    }
  }
  return {
    allowed: true,
    target: {
      expectedRecipient: {
        provider_id: currentRecipient.provider_id,
        session_id: currentRecipient.session_id ?? expected.session_id,
        binding_nonce: currentRecipient.binding_nonce ?? null,
      },
    },
  };
}
