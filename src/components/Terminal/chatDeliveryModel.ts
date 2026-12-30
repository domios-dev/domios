import type { ChatSend, FrameKind, SendEcho, NormalizedChatMessage } from "@codeterm/chat-core";
import { matchesMatchedRow, normalizeChatText, outsideClaimedRecordSpace, parseDomiosMessage, timestampMs } from "@codeterm/chat-core";
import type { ChatSendStatus } from "./chatSendStatus";
import type { TabActivity } from "../../lib/tabActivity";
import type { CapsuleRegistry } from "./composerCapsules";
import type { ComposerReply } from "./composerReply";
import {
  isRemoteMessageAttachmentRefusal,
  remoteMessageAttachmentError,
  type RemoteChatFailure,
  type RemoteChatState,
} from "../../lib/remoteChatState";
import type { ExpectedChatRecipient } from "../../lib/types";
import {
  AUTO_RESEND_WINDOW_MS,
  isAutoResendableError,
  MAX_AUTO_RESEND_ATTEMPTS,
  resolveAutoResendTarget,
} from "./chatAutoResendModel";
import { msg } from "../../i18n";

export type DeliveryState = "sending" | "written" | "queued" | "uncertain" | "delivered" | "failed";
export interface DeliveryDraft {
  text: string;
  attachments: string[];
  recordedVoiceAttachments: string[];
  voiceTranscribing?: boolean;
  capsules: CapsuleRegistry;
  reply: ComposerReply | null;
  inlineReply?: boolean;
}
export interface ChatSendTarget {
  expectedRecipient?: ExpectedChatRecipient;
}
export type DeliverySend = ChatSend & { target?: ChatSendTarget; localAttempt?: { ptyId: string; bindingNonce: string }; droppedUploads?: string[]; dismissed?: boolean; status?: ChatSendStatus; requestFailed?: boolean; requestError?: string; requestUncertain?: boolean; requestHadResponse?: boolean; admissionSettled?: boolean; draft?: DeliveryDraft;
  choiceReply?: { questionId: string; key: string; label: string };
  wasHeld?: boolean; queueEdit?: { version: number; appended: string }; remoteFailure?: RemoteChatFailure & { state: RemoteChatState };
  /** True once the host wrote this send as the active turn's own prompt (not queued inside an earlier turn). */
  startedTurn?: boolean;
  /** True when this send was promoted by Stop to run as the next turn. */
  startedAfterStop?: boolean;
  writtenAtMs?: number;
  /** Host ids of failed attempts this send was retried from; their rows never reached the agent. */
  retiredSendIds?: readonly string[];
  /** When the owner clicked Retry/Resend, so the fresh attempt flows as a new message at the tail. */
  retriedAtMs?: number;
  /** When this send reached a settled state (delivered, failed, or dismissed), used to prune old settled records by age. */
  settledAtMs?: number;
  /** Number of automatic resend attempts already started for this send; strictly bounded and durable across reloads. */
  autoResendCount?: number;
  /** True only when a local pre-write request failure was proven transient and zero-write. */
  autoResendable?: boolean;
  /** Set in memory only on the window that originated or retried this send; never persisted. */
  ownedLocally?: boolean;
  /** Loaded from storage, not sent from this window: whatever turn runs now is not the one it was sent behind. */
  restored?: boolean };

export const UNAVAILABLE_SEND_FAILURE_REASON = msg("Message was not sent; the failure reason is unavailable.");
export const NO_ADMISSION_FAILURE_REASON = msg("No admission was recorded for the failed send request; no further failure reason is available.");

export function chatSendFailureReason(reason?: unknown): string {
  const message = typeof reason === "string" ? reason
    : reason && typeof reason === "object" && "message" in reason && typeof reason.message === "string" ? reason.message : "";
  // i18n-ignore: neutral stored failure key translated at render in ChatDeliveryState
  return message.trim().slice(0, 4096) || UNAVAILABLE_SEND_FAILURE_REASON;
}

export function deliveryError(send: DeliverySend): string | null | undefined {
  const reason = send.status?.error || send.requestError
    || (isRemoteMessageAttachmentRefusal(send.remoteFailure) ? remoteMessageAttachmentError(send.remoteFailure!) : undefined);
  return deliveryState(send) === "failed" ? chatSendFailureReason(reason) : reason;
}

function sameMatchedRow(left: ChatSendStatus["matched_row"], right: ChatSendStatus["matched_row"]): boolean {
  if (left == null || right == null) return left === right;
  if (left.ordinal !== right.ordinal || left.source.source_session_id !== right.source.source_session_id) return false;
  const a = left.source.record;
  const b = right.source.record;
  if (a.kind !== b.kind) return false;
  return a.kind === "structured" && b.kind === "structured"
    ? a.thread_id === b.thread_id && a.item_id === b.item_id
    : a.kind === "jsonl" && b.kind === "jsonl"
      && a.incarnation === b.incarnation && a.record_start === b.record_start && a.record_row === b.record_row;
}

function sameSystemSend(left: ChatSendStatus["system_send"], right: ChatSendStatus["system_send"]): boolean {
  if (left == null || right == null) return left === right;
  if (left.content !== right.content || left.sent_at_ms !== right.sent_at_ms
    || left.runtime_source_item_id !== right.runtime_source_item_id
    || (left.segments_version ?? undefined) !== (right.segments_version ?? undefined)
    || left.placement?.toolFlowId !== right.placement?.toolFlowId || left.placement?.inputAfterId !== right.placement?.inputAfterId) return false;
  if (left.segments === right.segments) return true;
  if (!left.segments || !right.segments || left.segments.length !== right.segments.length) return false;
  return JSON.stringify(left.segments) === JSON.stringify(right.segments);
}

export function sameDeliveryStatus(left: ChatSendStatus | undefined, right: ChatSendStatus): boolean {
  return left === right || Boolean(left && left.ledger_id === right.ledger_id && left.sequence === right.sequence
    && left.send_id === right.send_id && left.state === right.state && left.correlationId === right.correlationId
    && left.pending_reason === right.pending_reason && left.error === right.error
    && sameMatchedRow(left.matched_row, right.matched_row) && sameSystemSend(left.system_send, right.system_send));
}

function mergeSystemSend(
  prior: ChatSendStatus["system_send"],
  incoming: ChatSendStatus["system_send"],
  sameSend: boolean,
): ChatSendStatus["system_send"] {
  if (!incoming) return sameSend ? prior : undefined;
  if (!sameSend || !prior || prior.content !== incoming.content) return incoming;
  if (prior.runtime_source_item_id && !incoming.runtime_source_item_id) incoming = { ...incoming, runtime_source_item_id: prior.runtime_source_item_id };
  if (prior.placement && !incoming.placement) incoming = { ...incoming, placement: prior.placement };
  const incomingSegments = incoming.segments?.length ? incoming.segments : undefined;
  const priorSegments = prior.segments?.length ? prior.segments : undefined;
  if (incomingSegments) {
    if (!priorSegments || (incoming.segments_version ?? 0) >= (prior.segments_version ?? 0)) return incoming;
    return { ...incoming, segments: prior.segments, segments_version: prior.segments_version };
  }
  return priorSegments ? { ...incoming, segments: prior.segments, segments_version: prior.segments_version } : incoming;
}

/** The host's verdict that a written message was not read; markers of the same names in the delivery ledger. */
const UNREAD_VERDICTS = ["agent_kept_unread:", "agent_refused_while_busy:", "agent_may_have_read:"];
/** Pending reason of a message written into a running turn that the agent has not shown it read. */
const AWAITING_AGENT_READ = "awaiting_agent_read";

/** The host draws a row for every message it writes, so beside this verdict a matching row proves no delivery. */
function hostSaysUnread(send: DeliverySend): boolean {
  return send.status?.state === "submit_unconfirmed"
    && UNREAD_VERDICTS.some((verdict) => send.status!.error?.startsWith(verdict));
}

/** The host drew this row at the write, so until the ledger confirms the send the row is no echo. */
function awaitsAgentRead(send: DeliverySend): boolean {
  return send.status?.state === "written" && send.status.pending_reason === AWAITING_AGENT_READ;
}

/** Also a turn that ended without an answer, which says nothing about whether the agent read the message. */
function hostDoubtsDelivery(send: DeliverySend): boolean {
  return hostSaysUnread(send)
    || (send.status?.state === "submit_unconfirmed" && Boolean(send.status.error?.startsWith("agent_turn_unanswered:")));
}

export function deliveryState(send: DeliverySend): DeliveryState {
  if (!send.correlationId && !send.status && !send.echo) return "uncertain";
  if (send.status?.state === "failed" || (!send.status && (send.requestFailed || isRemoteMessageAttachmentRefusal(send.remoteFailure)))) return "failed";
  if (hostSaysUnread(send)) return "uncertain";
  if (awaitsAgentRead(send)) return "sending";
  if (send.echo || send.status?.state === "delivered") return "delivered";
  if (!send.status && send.requestUncertain) return "uncertain";
  if (send.status?.state === "submit_unconfirmed") return "uncertain";
  return send.status?.state === "held" ? "queued" : "sending";
}

/** Echoes are recorded from the rendered projection once a send has been written; held/queued sends flush via host status events without keeping hidden tabs live. */
export function awaitsTranscriptEcho(sends: readonly DeliverySend[]): boolean {
  return sends.some((send) => {
    const state = deliveryState(send);
    return !send.dismissed && state !== "delivered" && state !== "failed" && state !== "queued";
  });
}

/** The ledger settles a user send `submit_unconfirmed` when its submit cycle ends, normally milliseconds before the
    transcript evidence; within the submit-key recovery bound after the live write it reads as awaiting confirmation. */
export const UNCONFIRMED_GRACE_MS = 10_000;

function unconfirmedGraceEndsAt(send: DeliverySend): number | null {
  return send.status?.state === "submit_unconfirmed" && !send.status.error && send.writtenAtMs != null
    ? send.writtenAtMs + UNCONFIRMED_GRACE_MS : null;
}

/** The earliest moment a live unconfirmed send turns uncertain, so the view can redraw exactly then. */
export function nextUnconfirmedGraceEnd(sends: readonly DeliverySend[], nowMs: number): number | null {
  let next: number | null = null;
  for (const send of sends) {
    const end = send.dismissed ? null : unconfirmedGraceEndsAt(send);
    if (end !== null && end > nowMs && (next === null || end < next)) next = end;
  }
  return next;
}

export function deliveryPresentation(
  send: DeliverySend, claimed = false, nowMs?: number, autoResendActive = false,
): DeliveryState {
  const state = deliveryState(send);
  if (state === "failed" && autoResendActive && canAutoResend(send, { nowMs })) return "sending";
  if (state === "queued" && claimed) return "sending";
  if (state === "uncertain" && nowMs !== undefined) {
    const graceEnd = unconfirmedGraceEndsAt(send);
    if (graceEnd !== null && nowMs < graceEnd) return "written";
  }
  return state === "sending" && send.status?.state === "written" ? "written" : state;
}

export const ACTIVE_TURN_HOLD = "held_active_turn";
/** Mid-turn message written to an agent that queues it behind the running turn until a tool boundary or Stop. */
export const QUEUED_IN_TURN = "queued_in_turn";
/** Unread waiting message re-queued on Stop so it runs immediately as the next turn. */
export const SENDING_AFTER_STOP = "sending_after_stop";
/** Non-person envelope parked on Stop until the person sends a message or restarts. */
export const STOPPED_BY_PERSON = "stopped_by_person";

export type HostSendLedger = ReadonlyMap<string, Pick<ChatSendStatus, "state" | "pending_reason">>;

/** The host still owes this send a write. A stored hold its current ledger does not list proves nothing is waiting. */
export function waitsOnHost(send: DeliverySend, ledger?: HostSendLedger): boolean {
  const state = deliveryState(send);
  if (state !== "queued" && (state === "delivered" || send.status?.pending_reason !== ACTIVE_TURN_HOLD)) return false;
  return ledger === undefined || (send.status != null && ledger.get(send.status.send_id)?.state === "held");
}

/** A send waits for the running turn when the host holds it for that turn, or while the agent is mid-turn. */
export function queuedBehindTurn(send: DeliverySend, activity: TabActivity["kind"]): boolean {
  if (activity === "failed") return false;
  if (send.status?.state === "written" && send.status.pending_reason === QUEUED_IN_TURN) return activity === "working";
  return deliveryState(send) === "queued"
    && (send.status?.pending_reason === ACTIVE_TURN_HOLD || send.status?.pending_reason === SENDING_AFTER_STOP || activity === "working");
}

/** Counts person messages waiting behind the running turn that Stop delivers next, never startup/recovery holds or turn-starting writes. */
export function isWaitingSend(send: DeliverySend, ledger?: HostSendLedger, activity?: TabActivity["kind"]): boolean {
  if (send.dismissed || send.status?.system_send) return false;
  const state = deliveryPresentation(send);
  if (state === "queued") return send.status?.pending_reason === ACTIVE_TURN_HOLD && waitsOnHost(send, ledger);
  return state === "written" && send.status?.pending_reason === QUEUED_IN_TURN && activity === "working";
}

/** Sends nothing has confirmed yet: each keeps its bubble until it is delivered or dismissed. */
export function undeliveredSends(sends: readonly DeliverySend[]): readonly DeliverySend[] {
  return sends.filter((send) => !send.dismissed && deliveryState(send) !== "delivered");
}

/** Held sends with no local record, such as those from another window; a status carries no text to draw a bubble from. */
export function unownedHeldSends(sends: readonly DeliverySend[], statuses: readonly ChatSendStatus[]): number {
  return statuses.filter((status) => status.state === "held" && !status.system_send && status.correlationId != null
    && !sends.some((send) => send.correlationId === status.correlationId)).length;
}

function matchesDeliveryStatus(send: DeliverySend, status: ChatSendStatus): boolean {
  if (status.correlationId != null && status.correlationId === send.correlationId) return true;
  return Boolean(send.status?.send_id && send.status.send_id === status.send_id);
}

/** `observedAtMs` marks a status this window received live; only a live `written` stamps the write time that
    bounds the unconfirmed grace, never a restored, snapshot-read or re-announced one. */
export function applyDeliveryStatus(send: DeliverySend, status: ChatSendStatus, observedAtMs?: number): DeliverySend {
  if (!matchesDeliveryStatus(send, status)) return send;
  if (send.status?.ledger_id === status.ledger_id && send.status.sequence > status.sequence) return send;
  if (send.status?.state === "delivered" && status.state !== "delivered") return send;
  let requeuedFromMidTurn = false;
  if (send.status?.send_id === status.send_id && send.status.ledger_id === status.ledger_id) {
    if (send.status.state === "failed" && status.state !== "failed" && status.state !== "delivered") return send;
    requeuedFromMidTurn = send.status.state === "written"
      && (send.status.pending_reason === QUEUED_IN_TURN || send.status.pending_reason === AWAITING_AGENT_READ)
      && (status.pending_reason === SENDING_AFTER_STOP || status.pending_reason === STOPPED_BY_PERSON || status.pending_reason === "stopped_by_agent");
    if ((send.status.state === "written" || send.status.state === "submit_unconfirmed") && status.state === "held"
      && !requeuedFromMidTurn) return send;
    if (send.status.state === "submit_unconfirmed" && status.state === "written") return send;
  }
  const mergedSystemSend = mergeSystemSend(send.status?.system_send, status.system_send, send.status?.send_id === status.send_id);
  const nextStatus = mergedSystemSend === status.system_send ? status : { ...status, system_send: mergedSystemSend };
  if (sameDeliveryStatus(send.status, nextStatus)) return send;
  const awaitingEvidence = (state?: ChatSendStatus["state"]) => state === "written" || state === "submit_unconfirmed";
  const writtenAtMs = !awaitingEvidence(nextStatus.state) ? undefined
    : awaitingEvidence(send.status?.state) ? send.writtenAtMs
      : nextStatus.state === "written" ? observedAtMs : undefined;
  const startedTurn = send.startedTurn || (nextStatus.state === "written" && !nextStatus.pending_reason);
  const startedAfterStop = send.startedAfterStop || nextStatus.pending_reason === SENDING_AFTER_STOP;
  return {
    ...send,
    ...(nextStatus.state === "failed" && nextStatus.error === "user_cancelled_queued_send" ? { dismissed: true } : {}),
    ...(send.wasHeld || nextStatus.state === "held" ? { wasHeld: true } : {}),
    ...(startedTurn ? { startedTurn: true } : {}),
    ...(startedAfterStop ? { startedAfterStop: true } : {}),
    matchedRow: nextStatus.matched_row ?? send.matchedRow,
    status: nextStatus,
    requestFailed: false,
    ...(send.requestError !== undefined || nextStatus.state === "failed"
      ? { requestError: nextStatus.state === "failed" ? chatSendFailureReason(nextStatus.error || send.requestError) : undefined } : {}),
    requestUncertain: false,
    autoResendable: undefined,
    remoteFailure: undefined,
    echo: nextStatus.state === "failed" || requeuedFromMidTurn ? undefined : send.echo,
    ...(writtenAtMs !== undefined || send.writtenAtMs !== undefined ? { writtenAtMs } : {}),
  };
}

export type AdmissionEvidence = "present" | "absent" | "unknown" | "not_applicable";

/** Only a send whose request this window no longer owns needs admission evidence; one still being prepared or
    requested has sent nothing yet, so its absence from the ledger proves no uncertainty. */
export function needsAdmissionEvidence(send: DeliverySend, ownedHere: boolean): boolean {
  return !ownedHere && !send.dismissed && !send.status && !send.admissionSettled && Boolean(send.correlationId);
}

export function reconcileAdmissionEvidence(send: DeliverySend, evidence: AdmissionEvidence): DeliverySend {
  if (send.status || deliveryState(send) === "delivered" || deliveryState(send) === "failed") return send;
  if (evidence === "not_applicable") return { ...send, admissionSettled: true, requestUncertain: true };
  const failed = evidence === "absent" && send.requestHadResponse === false;
  const uncertain = !failed;
  if (send.requestFailed === failed && send.requestUncertain === uncertain && (!failed || send.autoResendable === true)) return send;
  return { ...send, requestFailed: failed, requestUncertain: uncertain,
    ...(failed ? { autoResendable: true } : {}),
    // i18n-ignore: neutral stored failure key translated at render in ChatDeliveryState
    ...(failed && !send.requestError ? { requestError: NO_ADMISSION_FAILURE_REASON } : {}) };
}

export function reconcileDeliverySnapshot(send: DeliverySend, statuses: readonly ChatSendStatus[]): DeliverySend {
  if (!send.status || deliveryState(send) === "delivered"
    || statuses.some((status) => status.send_id === send.status?.send_id)) return send;
  if (send.status.state === "written") {
    // A ledger that no longer lists the write leaves no evidence to wait for, so no grace survives it.
    const { writtenAtMs, ...unstamped } = send;
    return { ...(writtenAtMs === undefined ? send : unstamped),
      status: { ...send.status, state: "submit_unconfirmed", pending_reason: undefined } };
  }
  return send.status.state === "failed" ? { ...send, status: undefined } : send;
}

function ownsRowToken(send: DeliverySend, row: NormalizedChatMessage): boolean {
  return row.correlationId != null && send.correlationId === row.correlationId
    && (!send.matchedRow || matchesMatchedRow(row, send.matchedRow));
}

function claimsRowRecord(send: DeliverySend, row: NormalizedChatMessage): boolean {
  return send.matchedRow != null && matchesMatchedRow(row, send.matchedRow);
}

/** The host keys the user row it writes for a send by the ledger's send id, whatever that row's text says. */
function hostWroteRow(send: DeliverySend, row: NormalizedChatMessage): boolean {
  const hostSendId = send.status?.send_id;
  const twin = send.status?.system_send?.runtime_source_item_id ?? send.runtimeSourceItemId;
  const scope = send.status?.system_send?.placement?.sourceSessionId
    ?? send.status?.matched_row?.source.source_session_id ?? send.matchedRow?.source.source_session_id;
  if (twin && scope && row.sourceSessionId === scope && row.inheritedFromSessionId == null
    && (row.id === twin || row.sourceMessageId === twin || row.archivedSourceItemId === twin)) return true;
  return hostSendId != null && row.inheritedFromSessionId == null && (row.id === hostSendId || row.sourceMessageId === hostSendId
    || (send.status?.system_send != null && row.archivedSourceItemId === hostSendId
      && (send.matchedRow == null || row.sourceSessionId === send.matchedRow.source.source_session_id)));
}

function ownsBubble(send: DeliverySend, row: NormalizedChatMessage): boolean {
  return row.id === send.id || (row.sourceMessageId === send.id && row.correlationId != null
    && row.correlationId === send.correlationId && row.inheritedFromSessionId == null);
}

/** A claim links by echo only to its session's rows whose record identity cannot contradict it. */
function echoesRow(send: DeliverySend, row: NormalizedChatMessage): boolean {
  if (send.echo?.rowId && send.echo.sourceSessionId === row.sourceSessionId && row.inheritedFromSessionId == null) {
    return row.id === send.echo.rowId || row.sourceMessageId === send.echo.rowId;
  }
  return row.archivedSourceItemId == null && (!send.matchedRow || outsideClaimedRecordSpace(row, send.matchedRow)) && deliveryState(send) !== "failed"
    && send.echo?.timestampMs === timestampMs(row.timestamp) && send.echo.content === normalizeChatText(row.content).toLowerCase();
}

/** A row the host wrote for one of `sends` belongs to it, so no other send's text echo may claim it. */
export function hostRowOfOtherSend(sends: readonly DeliverySend[], send: DeliverySend, row: NormalizedChatMessage): boolean {
  return sends.some(other => other !== send && other.id !== send.id && hostWroteRow(other, row));
}

/** Single-send predicate matching `sendsForRow(sends, row).includes(send)`; pass `sends` so host rows stay exclusive. */
export function sendMatchesRow(send: DeliverySend, row: NormalizedChatMessage, sends: readonly DeliverySend[] = []): boolean {
  if (row.type !== "user" && row.type !== "local_command") return false;
  return ownsBubble(send, row) || hostWroteRow(send, row) || ownsRowToken(send, row) || claimsRowRecord(send, row)
    || (echoesRow(send, row) && !hostRowOfOtherSend(sends, send, row));
}

/** Every send a row settles: one merged record can carry several, while a local bubble belongs to its send alone. */
export function sendsForRow(sends: readonly DeliverySend[], row: NormalizedChatMessage): DeliverySend[] {
  if (row.type !== "user" && row.type !== "local_command") return [];
  const own = sends.find(send => ownsBubble(send, row));
  if (own) return [own];
  const hostOwned = sends.some(send => hostWroteRow(send, row));
  return sends.filter(send => hostWroteRow(send, row) || ownsRowToken(send, row) || claimsRowRecord(send, row)
    || (!hostOwned && echoesRow(send, row)));
}

/** The send whose identity a row carries; a merged record prefers a send the owner kept. */
export function sendForRow(sends: readonly DeliverySend[], row: NormalizedChatMessage): DeliverySend | undefined {
  if (row.type !== "user" && row.type !== "local_command") return;
  const own = sends.find(send => ownsBubble(send, row));
  if (own) return own;
  const owners = [...sends.filter(send => hostWroteRow(send, row)), ...sends.filter(send => ownsRowToken(send, row)),
    ...sends.filter(send => claimsRowRecord(send, row))];
  return owners.find(send => !send.dismissed) ?? owners[0] ?? sends.find(send => echoesRow(send, row));
}

export function deliverySendForRow(sends: readonly DeliverySend[], row: NormalizedChatMessage): DeliverySend | undefined {
  const owner = sendForRow(sends, row);
  if (!owner || deliveryState(owner) === "delivered") return owner;
  return sends.find(send => {
    const match = send.matchedRow ?? send.status?.matched_row;
    return !send.dismissed && deliveryState(send) === "delivered"
      && match?.source.record.kind === "structured" && matchesMatchedRow(row, match);
  }) ?? owner;
}

export function reconcileDeliveryStatusesModel(
  current: readonly DeliverySend[], statuses: readonly ChatSendStatus[],
  requested: readonly DeliverySend[] = current,
): readonly DeliverySend[] {
  return current.flatMap((send) => {
    const prior = requested.find((item) => item.id === send.id);
    const bySendId = send.status?.send_id
      ? statuses.find((item) => item.send_id === send.status?.send_id)
      : undefined;
    const candidates = statuses.filter(item => item.correlationId != null && item.correlationId === send.correlationId);
    const status = bySendId ?? candidates.find(item => item.send_id === send.status?.send_id) ?? candidates[candidates.length - 1];
    if (status) return [applyDeliveryStatus(send, status)];
    if (!prior || prior.status !== send.status || prior.correlationId !== send.correlationId
      || prior.requestFailed !== send.requestFailed) return [send];
    if (isStaleSystemHold(send, statuses)) return [];
    return [reconcileDeliverySnapshot(send, statuses)];
  });
}

/** A queued report or message the daemon sent this tab exists only in the daemon's ledger. Once the
    authoritative status read no longer lists it, nothing will ever release it, so it leaves the queue.
    The user's own sends are never pruned this way. */
export function isStaleSystemHold(send: DeliverySend, statuses: readonly ChatSendStatus[]): boolean {
  return Boolean(send.status?.system_send) && send.status?.state === "held" && !send.dismissed
    && !statuses.some((status) => status.send_id === send.status?.send_id
      || (status.correlationId != null && status.correlationId === send.correlationId));
}

export function deliveryProjectionSends(
  sends: readonly DeliverySend[], resetCutoffMs: number | null = null, queuedIds: ReadonlySet<string> = new Set(),
  deliveredAt: ReadonlyMap<string, number> = new Map(), ledger?: HostSendLedger,
  currentTurn?: { sourceSessionId: string; toolFlowId: string } | null,
): readonly (DeliverySend & { echoEligible: boolean })[] {
  return sends.filter((send) => send.dismissed || resetCutoffMs == null || deliveryState(send) !== "delivered" || send.sentAtMs >= resetCutoffMs)
    .map((send) => {
      const frame = send.status?.system_send ? parseDomiosMessage(send.content) : null;
      const state = deliveryState(send);
      const placement = send.status?.system_send?.placement ?? send.placement;
      const matchedRow = send.status?.matched_row ?? send.matchedRow;
      return {
        ...send,
        matchedRow: placement && matchedRow?.source.source_session_id !== placement.sourceSessionId ? undefined : matchedRow,
        hostSendId: send.status?.send_id,
        runtimeSourceItemId: send.status?.system_send?.runtime_source_item_id ?? send.runtimeSourceItemId,
        placement,
        routed: send.status?.system_send != null,
        routedContent: send.status?.system_send?.content,
        hostTimed: send.status?.system_send?.sent_at_ms != null,
        segments: send.status?.system_send?.segments?.length ? send.status.system_send.segments
          : frame ? [{ type: "frame" as const, kind: (frame.attrs.from === "cli" ? "system" : frame.attrs.from) as FrameKind, from: frame.attrs.from, attrs: frame.attrs, body: frame.body,
            tip: frame.content.slice(frame.body.length).match(/<tip>([\s\S]*?)<\/tip>/)?.[1] ?? null }] : send.segments,
        delivered: state === "delivered",
        currentTurn: state === "delivered" && currentTurn != null && send.status?.system_send?.placement?.toolFlowId === currentTurn.toolFlowId
          && send.status?.system_send?.placement?.sourceSessionId === currentTurn.sourceSessionId,
        unconfirmed: hostDoubtsDelivery(send),
        uncertain: state === "uncertain" && !hostSaysUnread(send),
        // Beside this verdict an echo is only the host's own row, so it must not stand for a delivered message.
        echo: hostSaysUnread(send) || awaitsAgentRead(send) ? undefined : send.echo,
        echoEligible: state !== "failed",
        neverWritten: state === "queued",
        // Routed receipts need the same fallback time in every window.
        flowAtMs: send.status?.system_send?.sent_at_ms
          ?? Math.max(send.sentAtMs, send.retriedAtMs ?? 0, deliveredAt.get(send.id) ?? 0),
        // A voice note waits at the tail only while this window is still preparing it.
        held: Boolean(send.draft?.recordedVoiceAttachments.length && !send.restored && state === "sending" && !send.echo)
          || queuedIds.has(send.id)
          || waitsOnHost(send, ledger),
        afterTurn: state === "failed" && send.status?.error === "withdrawn_unread"
          ? (send.startedTurn ? (send.startedAfterStop ? "between_interrupts" as const : "before_interrupt" as const) : true)
          : false,
        retiredSendIds: state === "failed" && send.status?.send_id && send.status.send_id !== send.id && send.status.error === "withdrawn_unread"
          ? [...new Set([...(send.retiredSendIds ?? []), send.status.send_id])]
          : send.retiredSendIds,
      };
    });
}

export function canDeleteChatSend(send: DeliverySend): boolean {
  if (send.dismissed || deliveryState(send) === "delivered") return false;
  if (!send.correlationId || send.status?.system_send) return canDismissSettledChatSend(send);
  return !!send.status || deliveryState(send) === "failed" || deliveryState(send) === "uncertain";
}

export function canDismissSettledChatSend(send: DeliverySend): boolean {
  return !send.dismissed && (deliveryState(send) === "failed" || send.status?.state === "submit_unconfirmed"
    || (!send.correlationId && !send.status && deliveryState(send) === "uncertain"));
}

export function canEditChatSend(send: DeliverySend): boolean {
  return !send.dismissed && !send.status?.system_send && deliveryState(send) === "uncertain";
}

export function visibleDeliveryRows(
  rows: readonly NormalizedChatMessage[], sends: readonly DeliverySend[], echoes?: ReadonlyMap<string, SendEcho>,
): NormalizedChatMessage[] {
  const retired = new Set(sends.flatMap((send) => send.retiredSendIds ?? []));
  // The host withdraws the row of a send that failed, so the send's own bubble stands alone.
  for (const send of sends) {
    const written = send.status?.send_id;
    if (written && written !== send.id && deliveryState(send) === "failed" && rows.some((row) => row.id === send.id)) retired.add(written);
  }
  if (retired.size > 0) rows = rows.filter((row) => !retired.has(row.id));
  if (sends.length === 0 || !sends.some((send) => send.dismissed)) return rows as NormalizedChatMessage[];
  const reconciled = echoes ? sends.map((send) => ({ ...send, echo: send.echo ?? echoes.get(send.id) })) : sends;
  return rows.flatMap((row) => {
    const settled = sendsForRow(reconciled, row);
    if (!settled.some(send => send.dismissed)) return [row];
    return settled.every(send => send.dismissed) ? [] : [withoutDismissedSegments(row, settled)];
  });
}

/** A merged record keeps its live sends' text; it drops only segments that carry a dismissed send's token. */
function withoutDismissedSegments(row: NormalizedChatMessage, settled: readonly DeliverySend[]): NormalizedChatMessage {
  const dismissed = new Set(settled.flatMap(send => send.dismissed && send.correlationId ? [send.correlationId] : []));
  const segments = row.segments?.filter(segment => !(segment.correlationId != null && dismissed.has(segment.correlationId)));
  if (!segments || segments.length === row.segments!.length || !segments.some(segment => segment.correlationId != null)) return row;
  const key = [...dismissed].sort().join("\n");
  const cached = strippedRows.get(row);
  if (cached?.key === key) return cached.row;
  const content = segments.every(segment => segment.type === "text")
    ? segments.map(segment => segment.type === "text" ? segment.text : "").join("").trim() : row.content;
  const stripped = { ...row, content, segments };
  strippedRows.set(row, { key, row: stripped });
  return stripped;
}

const strippedRows = new WeakMap<NormalizedChatMessage, { key: string; row: NormalizedChatMessage }>();

/** A routed send carries its sender's frame, which the composer cannot reissue, so the owner resends it with the CLI. */
export function resendsWithCli(send: DeliverySend): boolean {
  return !send.dismissed && Boolean(send.status?.system_send) && deliveryState(send) === "failed";
}

export function canRetryChatSend(send: DeliverySend): boolean {
  if (send.dismissed || send.status?.system_send || deliveryState(send) !== "failed") return false;
  const draft = send.draft;
  return !draft || Boolean(draft.text.trim() || draft.attachments.length || draft.recordedVoiceAttachments.length || draft.reply);
}

export interface AutoResendContext {
  currentRecipient?: ExpectedChatRecipient | null;
  nowMs?: number;
  sends?: readonly DeliverySend[];
  lastStopAt?: number;
}

/** True when a newer non-dismissed user send exists in the tab after this send's latest attempt. */
export function isSupersededByNewerSend(send: DeliverySend, sends: readonly DeliverySend[]): boolean {
  const attemptAtMs = send.retriedAtMs ?? send.sentAtMs;
  const sendIndex = sends.findIndex((item) => item.id === send.id);
  return sends.some((other, index) => {
    if (other.id === send.id || other.dismissed || other.status?.system_send) return false;
    const otherAtMs = other.retriedAtMs ?? other.sentAtMs;
    return otherAtMs > attemptAtMs || (otherAtMs === attemptAtMs && sendIndex >= 0 && index > sendIndex);
  });
}

/** True only for proven, non-permanent zero-write failures owned by this window within freshness and retry bounds. */
export function canAutoResend(send: DeliverySend, context?: AutoResendContext): boolean {
  if (send.ownedLocally !== true || send.restored) return false;
  if (!canRetryChatSend(send) || send.remoteFailure != null) return false;
  if (send.draft?.voiceTranscribing || isRemoteMessageAttachmentRefusal(send.remoteFailure)) return false;
  if (send.draft && send.droppedUploads?.length && !send.draft.text.trim() && !send.draft.attachments.length && !send.draft.reply) return false;
  if ((send.autoResendCount ?? 0) >= MAX_AUTO_RESEND_ATTEMPTS) return false;
  const attemptAtMs = send.retriedAtMs ?? send.sentAtMs;
  const now = context?.nowMs ?? Date.now();
  if (now - attemptAtMs > AUTO_RESEND_WINDOW_MS) return false;
  if (context?.lastStopAt != null && context.lastStopAt >= attemptAtMs) return false;
  if (context?.sends && isSupersededByNewerSend(send, context.sends)) return false;
  const provenTransient = send.status?.state === "failed"
    ? isAutoResendableError(send.status.error)
    : send.autoResendable === true && (send.requestError == null || !send.requestError.includes("admission_unknown:"));
  if (!provenTransient) return false;
  if (context?.currentRecipient !== undefined) {
    return resolveAutoResendTarget(send, context.currentRecipient ?? undefined).allowed;
  }
  return true;
}
