import { deliveryReasonBelow } from "./chatPendingPresentation";
import { useRef, useState } from "react";
import { describeError, isAuthoredCause, parseMissingFolderFailure } from "../../lib/describeError";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import { providerLimitLabel } from "./providerLimitLabel";
import {
  ACTIVE_TURN_HOLD,
  NO_ADMISSION_FAILURE_REASON,
  QUEUED_IN_TURN,
  SENDING_AFTER_STOP,
  UNAVAILABLE_SEND_FAILURE_REASON,
  type DeliveryState,
} from "./chatDeliveryModel";
import {
  formatProvenZeroWriteRefusal,
  isProvenZeroWriteRefusal,
  MISSING_FOLDER_REFUSAL_CODE,
  ZERO_WRITE_REFUSAL_CODE,
} from "./chatZeroWriteRefusal";
import { DEFAULT_AUTH_BLOCKED_MESSAGE } from "./prewriteAuthRefusal";
import { t, msg } from "../../i18n";

const LABEL: Record<Exclude<DeliveryState, "delivered">, string> = {
  sending: msg("Sending"),
  written: msg("Awaiting confirmation"),
  queued: msg("Queued for the agent"),
  uncertain: msg("Delivery unconfirmed; may have reached the agent"),
  failed: msg("Not delivered"),
};
const QUEUED_BEHIND_TURN = msg("Queued until the current turn ends");
const QUEUED_BEHIND_TURN_STOP_SENDS = msg("Waiting for this turn to finish — Stop sends it now");
const SENDING_AFTER_STOP_LABEL = msg("Sending next after stop");
const EXPIRED_NOT_DELIVERED = msg("Not delivered: wake deadline expired before the machine connected.");
/** The turn ended without the agent's answer, so the message may or may not have arrived; the reason follows. */
const TURN_UNANSWERED = "agent_turn_unanswered:";
const RESEND_WITH_CLI = msg("Resend with domios send.");
/** The agent holds the written message unread, so a resend can reach it a second time. */
const KEPT_BY_AGENT = "agent_kept_unread:";
/** The agent worked on, or ended, without showing whether it read the message; the rest says which. */
const MAY_HAVE_READ = "agent_may_have_read:";
const REFUSED_WHILE_BUSY ="agent_refused_while_busy:";
const EDIT_AND_RESEND = msg("Edit and resend");
const RESEND_MAY_REPEAT = msg("Edit and resend (may arrive twice)");
/** Stop took the message back before the agent read it. */
const WITHDRAWN_UNREAD = "withdrawn_unread";
function withdrawnNoticeText(agentName?: string): string {
  const name = agentName?.trim();
  if (!name || /^the agent$/i.test(name)) return t("Stopped before the agent read it");
  return t("Stopped before {name} read it", { name });
}
/** Runtime failure codes and stored canonical keys that reach the bubble, translated when drawn. */
const FAILURE_COPY: Record<string, string> = {
  chat_backend_recipient_changed_before_write: msg("Not delivered: the agent restarted before this message reached it."),
  launch_degraded_before_write: msg("Not delivered: the agent did not start. Your text is kept. Open the chat with the button in its notice, then press Retry here."),
  [MISSING_FOLDER_REFUSAL_CODE]: msg("Not sent — the folder of this chat is gone."),
  [ZERO_WRITE_REFUSAL_CODE]: msg("Not sent."),
  "Not sent — the folder of this chat is gone.": msg("Not sent — the folder of this chat is gone."),
  "Not sent.": msg("Not sent."),
  [UNAVAILABLE_SEND_FAILURE_REASON]: UNAVAILABLE_SEND_FAILURE_REASON,
  [NO_ADMISSION_FAILURE_REASON]: NO_ADMISSION_FAILURE_REASON,
  "No message was sent because the prepared message is empty.": msg("No message was sent because the prepared message is empty."),
  [DEFAULT_AUTH_BLOCKED_MESSAGE]: DEFAULT_AUTH_BLOCKED_MESSAGE,
};

const RAW_TRANSPORT_PATTERN = /\/api\/|\bHTTP\s+\d{3}\b|^\s*\{/;
const INTERNAL_FAILURE_CODE_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
const RAW_PATH_PATTERN = /(?:^|[\s"'`(])(?:\\\\\?\\|[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\|\/(?:Users|home|tmp|var|etc|opt|mnt|Volumes|private|root|proc)\/)/;
const RAW_TOKEN_PATTERN = /\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{8,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b|(?:authorization|token|api[_-]?key|secret|password)\s*[:=]\s*\S+/i;
const RAW_INTERNAL_ERROR_PATTERN = /\r|\n|\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|panicked at|stack backtrace|jsonrpc|method_not_found|invalid_params|internal_error)\b|\b(?:TypeError|ReferenceError|SyntaxError|RangeError):|\bOs\s*\{|\bRuntimeFailure::|^\s*at\s+\S+\s*\(/i;
const FAILED_REFUSAL_MARKERS = ["runtime_rejected_before_write:", "runtime_preflight_before_write:", "expired_not_delivered:"];

function stripFailedRefusalMarker(reason: string): string {
  const marker = FAILED_REFUSAL_MARKERS.find(prefix => reason.includes(prefix));
  return marker ? reason.slice(reason.indexOf(marker) + marker.length).trim() : reason;
}

function isSafeVisibleReason(detail: string): boolean {
  return Boolean(detail)
    && detail.length <= 240
    && !RAW_TRANSPORT_PATTERN.test(detail)
    && !INTERNAL_FAILURE_CODE_PATTERN.test(detail)
    && !RAW_PATH_PATTERN.test(detail)
    && !RAW_TOKEN_PATTERN.test(detail)
    && !RAW_INTERNAL_ERROR_PATTERN.test(detail);
}

function formatAuthoredFailure(trimmedError: string): string | null {
  if (!isAuthoredCause(trimmedError)) return null;
  const title = describeError(trimmedError).title.trim();
  if (!title) return null;
  return FAILURE_COPY[title] ? t(FAILURE_COPY[title]) : title;
}

function sanitizeFailureReason(trimmedError: string, agentName?: string): string | null {
  if (!trimmedError) return null;
  if (trimmedError === WITHDRAWN_UNREAD) return withdrawnNoticeText(agentName);
  if (parseMissingFolderFailure(trimmedError)) return t("Not sent — the folder of this chat is gone.");
  if (FAILURE_COPY[trimmedError]) return t(FAILURE_COPY[trimmedError]);
  const authored = formatAuthoredFailure(trimmedError);
  if (authored) return authored;
  if (isProvenZeroWriteRefusal(trimmedError)) return formatProvenZeroWriteRefusal(trimmedError);
  if (!isSafeVisibleReason(trimmedError)) return t("Not sent.");
  return trimmedError;
}

function visibleNotSentText(reason: string): string {
  if (parseMissingFolderFailure(reason)) return t("Not sent — the folder of this chat is gone.");
  if (FAILURE_COPY[reason]) return t(FAILURE_COPY[reason]);
  const authored = formatAuthoredFailure(reason);
  if (authored) return authored;
  if (reason === "expired_not_delivered" || reason === "wake_deadline_exceeded") return t(EXPIRED_NOT_DELIVERED);
  if (isProvenZeroWriteRefusal(reason)) return formatProvenZeroWriteRefusal(reason);
  const detail = stripFailedRefusalMarker(reason);
  if (!isSafeVisibleReason(detail)) return t("Not sent");
  if (/^(?:not sent|not delivered)\b/i.test(detail)) return detail;
  return t("Not sent — {detail}", { detail });
}

/** Says under the bubble why a message may be unread, with its one way to send it again; nothing goes out by itself.
 *  Only a message proven unread is resent in one click: any other may arrive twice, so it returns to the composer. */
export function UnreadMessageNotice({ state, error, onResend, onRetry, onEdit, quietFailure = false, agentName }: {
  state?: DeliveryState; error?: string | null; onResend?: () => void; onRetry?: () => void; onEdit?: () => void; quietFailure?: boolean; agentName?: string;
}) {
  const reason = error?.trim() ?? "";
  const withdrawn = state === "failed" && reason === WITHDRAWN_UNREAD;
  const provenNotSent = state === "failed" && !quietFailure && !withdrawn && Boolean(reason);
  // Without a reason the message may simply be waiting for the agent's next step.
  if (!withdrawn && !provenNotSent && (state !== "uncertain" || !reason)) return null;
  if (provenNotSent) {
    return <div className="flex flex-wrap items-center gap-x-2 text-xs text-[var(--ct-muted-fg)]">
      <span>{visibleNotSentText(reason)}</span>
      {onRetry && <button type="button" className="underline hover:text-[var(--ct-fg)]" onClick={onRetry}>{t("Retry")}</button>}
    </div>;
  }
  const kept = reason.startsWith(KEPT_BY_AGENT);
  const unproven = reason.startsWith(MAY_HAVE_READ);
  const text = withdrawn ? withdrawnNoticeText(agentName) : kept ? t("Not read yet; the agent may still read it")
    : unproven ? reason.slice(MAY_HAVE_READ.length).trim() : reason.startsWith(REFUSED_WHILE_BUSY) ? t("Not read; the agent was busy") : t(LABEL.uncertain);
  const action = withdrawn ? { label: t("Resend"), run: onResend } : { label: kept || unproven ? t(RESEND_MAY_REPEAT) : t(EDIT_AND_RESEND), run: onEdit };
  return <div className="flex flex-wrap items-center gap-x-2 text-xs text-[var(--ct-muted-fg)]">
    <span>{text}</span>
    {action.run && <button type="button" className="underline hover:text-[var(--ct-fg)]" onClick={action.run}>{action.label}</button>}
  </div>;
}

export function ChatDeliveryState({ state, error, pendingReason, systemSend = false, onRetry, onRemove, onEdit, resendWithCli = false, queuedBehindTurn = false, inline = false, quietFailure = false, agentName }: {
  state: DeliveryState; error?: string | null; pendingReason?: string | null; systemSend?: boolean; onRetry?: () => void; onRemove?: () => void; onEdit?: () => void; resendWithCli?: boolean; queuedBehindTurn?: boolean; inline?: boolean; quietFailure?: boolean; agentName?: string;
}) {
  if (state === "delivered") return null;
  const trimmedError = error?.trim() ?? "";
  const refusalMarker = state === "failed" ? FAILED_REFUSAL_MARKERS.find(marker => trimmedError.includes(marker))
    : state === "uncertain" ? [REFUSED_WHILE_BUSY, KEPT_BY_AGENT, MAY_HAVE_READ].find(marker => trimmedError.includes(marker)) : null;
  const unanswered = state === "uncertain" && trimmedError.startsWith(TURN_UNANSWERED)
    ? trimmedError.slice(TURN_UNANSWERED.length).trim() : "";
  const rawRefusal = refusalMarker && trimmedError.includes(refusalMarker)
    ? trimmedError.slice(trimmedError.indexOf(refusalMarker) + refusalMarker.length).trim() : null;
  const refusal = rawRefusal
    ? (state === "failed" && !isSafeVisibleReason(rawRefusal) ? t("Not sent.") : rawRefusal)
    : state === "failed" && (trimmedError === "expired_not_delivered" || trimmedError === "wake_deadline_exceeded")
      ? t(EXPIRED_NOT_DELIVERED) : null;
  const resendHint = state === "failed" && resendWithCli;
  const failure = state === "failed" && !quietFailure
    ? sanitizeFailureReason(trimmedError, agentName) || t(UNAVAILABLE_SEND_FAILURE_REASON) : null;
  const limitLabel = state === "queued" && pendingReason?.startsWith("provider_limit_until:")
    ? providerLimitLabel(Number(pendingReason.slice("provider_limit_until:".length))) : null;
  const waitingLabel = limitLabel || (state === "queued" && pendingReason === SENDING_AFTER_STOP
    ? t(SENDING_AFTER_STOP_LABEL)
    : !systemSend && ((state === "queued" && pendingReason === ACTIVE_TURN_HOLD)
      || (state === "written" && pendingReason === QUEUED_IN_TURN)) && queuedBehindTurn
      ? t(QUEUED_BEHIND_TURN_STOP_SENDS)
      : state === "queued" && queuedBehindTurn
        ? t(QUEUED_BEHIND_TURN)
        : null);
  const reason = refusal || failure || (unanswered && `${t(LABEL.uncertain)}. ${unanswered}`) || waitingLabel || t(LABEL[state]);
  const label = resendHint ? `${reason} ${t(RESEND_WITH_CLI)}` : reason;
  const actions = state === "failed" || state === "uncertain"
    ? [{ label: t("Retry"), run: state === "failed" ? onRetry : undefined },
      { label: refusalMarker === KEPT_BY_AGENT || refusalMarker === MAY_HAVE_READ ? t(RESEND_MAY_REPEAT) : t(EDIT_AND_RESEND), run: state === "uncertain" ? onEdit : undefined },
      { label: t("Remove"), run: onRemove }].filter(action => action.run)
    : [];
  const reasonBelow = Boolean(waitingLabel) && deliveryReasonBelow(state, pendingReason, queuedBehindTurn);
  return <span role="status" aria-live="polite" aria-label={label}
    className={`ct-delivery${inline ? " ct-delivery--inline" : ""}${reasonBelow ? " ct-delivery--below" : ""}`} data-state={state} title={label}>
    {/* Every state is just the dot, with the reason in its tooltip; when something needs the person (failed /
        uncertain) the dot opens a small menu with the actions, inline in a notice header as well as under a bubble. */}
    {actions.length > 0 ? <DeliveryActions key={state} label={label} actions={actions} />
      : <span className="ct-delivery__dot" aria-hidden="true" />}
    {reasonBelow && waitingLabel && <span className="ct-delivery__reason">{waitingLabel}</span>}
  </span>;
}

function DeliveryActions({ label, actions }: { label: string; actions: { label: string; run?: () => void }[] }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return <>
    <button ref={anchor} type="button" className="ct-delivery__trigger" aria-label={label} title={label}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span className="ct-delivery__dot" aria-hidden="true" />
    </button>
    <AnchoredPopover open={open} anchor={anchor} onClose={() => setOpen(false)}>
      <div role="dialog" aria-label="Delivery actions" className="ct-menu" onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null) && event.relatedTarget !== anchor.current) setOpen(false);
      }}>
        {actions.map((action, index) => <button key={action.label} type="button" className="ct-menu-row"
          ref={index === 0 ? button => { button?.focus({ preventScroll: true }); } : undefined}
          onClick={() => { setOpen(false); anchor.current?.focus({ preventScroll: true }); action.run?.(); }}>{action.label}</button>)}
      </div>
    </AnchoredPopover>
  </>;
}
