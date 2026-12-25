import { describeError, parseMissingFolderFailure } from "../../lib/describeError";
import { t } from "../../i18n";
import { isProvenPrewriteAuthRefusal } from "./prewriteAuthRefusal";

export const MISSING_FOLDER_REFUSAL_CODE = "missing_folder_refusal";
export const ZERO_WRITE_REFUSAL_CODE = "zero_write_refusal";

function refusalBodyText(error: unknown): string {
  const object = error && typeof error === "object" ? error as { body?: unknown; message?: unknown } : null;
  if (typeof object?.body === "string") return object.body;
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "";
}

/** Explicit `DeliveryError` / `SendRejection` codes proven to fail before any admission, queue, hold, or write. */
const PROVEN_ZERO_WRITE_REFUSAL_CODES = new Set([
  "tab_busy_refused",
  "concierge_read_only",
  "reserved_client_token",
  "plan_limit_locked",
  "payload_too_large",
  "pty_unavailable",
  "tab_not_reachable_on_peer",
]);

/** Delivery states compatible with a pre-write refusal (`DeliveryError::to_json()` uses `"pending"` or `"refused"`). */
const ZERO_WRITE_DELIVERY_STATES = new Set(["refused", "pending"]);

/** True only when the server explicitly proved zero bytes were written AND nothing was held, queued, or parked. */
export function isProvenZeroWriteRefusal(error: unknown): boolean {
  const raw = refusalBodyText(error);
  if (!raw || raw.includes("admission_unknown:")) return false;
  const start = raw.indexOf("{");
  if (start < 0) return false;
  try {
    const parsed = JSON.parse(raw.slice(start)) as {
      ok?: unknown;
      admission?: unknown;
      safe_to_resend?: unknown;
      held?: unknown;
      queued?: unknown;
      send_id?: unknown;
      outbox_id?: unknown;
      delivery?: unknown;
      status?: unknown;
      error?: {
        code?: unknown;
        bytes_written?: unknown;
        delivery_state?: unknown;
        detail?: unknown;
      };
    };
    if (parsed.ok !== false) return false;
    if (parsed.admission === "unknown" || parsed.safe_to_resend === false) return false;
    if (parsed.held === true || parsed.queued === true) return false;
    if (parsed.send_id != null || parsed.outbox_id != null) return false;
    if (parsed.delivery === "pending" || parsed.status === "queued") return false;
    const err = parsed.error;
    if (!err || typeof err !== "object" || err.bytes_written !== false) return false;
    if (typeof err.code !== "string" || !PROVEN_ZERO_WRITE_REFUSAL_CODES.has(err.code)) return false;
    if (err.delivery_state != null && (typeof err.delivery_state !== "string" || !ZERO_WRITE_DELIVERY_STATES.has(err.delivery_state))) {
      return false;
    }
    if (typeof err.detail === "string" && /duplicate reservation|admission_unknown:/i.test(err.detail)) return false;
    return true;
  } catch {
    return false;
  }
}

const TRANSIENT_ZERO_WRITE_REFUSAL_CODES = new Set([
  "tab_busy_refused",
  "pty_unavailable",
]);

/** True only when a proven zero-write refusal has a transient code safe for automatic resend. */
export function isTransientZeroWriteRefusal(error: unknown): boolean {
  if (!isProvenZeroWriteRefusal(error)) return false;
  const raw = refusalBodyText(error);
  if (isProvenPrewriteAuthRefusal(raw) || parseMissingFolderFailure(error)) return false;
  if (raw.includes("runtime_rejected_before_write:") || raw.includes("expired_not_delivered:")) return false;
  const start = raw.indexOf("{");
  if (start < 0) return false;
  try {
    const parsed = JSON.parse(raw.slice(start)) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === "string" && TRANSIENT_ZERO_WRITE_REFUSAL_CODES.has(parsed.error.code);
  } catch {
    return false;
  }
}

/** Language-neutral refusal value stored in `requestError` so language changes and reloads re-render cleanly. */
export function rawProvenZeroWriteRefusal(error: unknown): string {
  if (parseMissingFolderFailure(error)) return MISSING_FOLDER_REFUSAL_CODE;
  const raw = refusalBodyText(error).trim();
  for (const marker of ["runtime_rejected_before_write:", "runtime_preflight_before_write:", "expired_not_delivered:"]) {
    if (raw.includes(marker)) return raw.slice(raw.indexOf(marker));
  }
  return raw || ZERO_WRITE_REFUSAL_CODE;
}

export function formatProvenZeroWriteRefusal(error: unknown): string {
  const raw = refusalBodyText(error);
  if (raw === MISSING_FOLDER_REFUSAL_CODE || parseMissingFolderFailure(error)) {
    return t("Not sent — the folder of this chat is gone.");
  }
  if (raw === ZERO_WRITE_REFUSAL_CODE) return t("Not sent.");
  for (const marker of ["runtime_rejected_before_write:", "runtime_preflight_before_write:", "expired_not_delivered:"]) {
    if (raw.includes(marker)) return raw.slice(raw.indexOf(marker));
  }
  const described = describeError(error, { operation: "sending this message" });
  if (described.title && !described.genericFallback) {
    return t("Not sent — {detail}", { detail: described.title });
  }
  return t("Not sent.");
}
