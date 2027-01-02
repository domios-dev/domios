import { normalizeChatText, timestampMs, type ChatSend, type NormalizedChatMessage } from "@codeterm/chat-core";
import { applyDeliveryStatus, deliveryState, type DeliveryDraft, type DeliverySend } from "./chatDeliveryModel";
import type { ChatSendStatus } from "./chatSendStatus";

type BodyRef = number;

interface DurableEcho {
  body: BodyRef;
  timestampMs: number | null;
}

interface DurableSystemSend {
  runtime_source_item_id?: string;
  placement?: ChatSend["placement"];
  body: BodyRef;
  sent_at_ms: number;
  segments?: NonNullable<ChatSendStatus["system_send"]>["segments"];
  segments_version?: number;
}

type DurableStatus = Omit<ChatSendStatus, "tab_id" | "system_send"> & {
  system_send?: DurableSystemSend;
};

interface DurableDraft {
  text: BodyRef;
  attachments: string[];
  recordedVoiceAttachments: string[];
  voiceTranscribing?: boolean;
  capsules: DeliveryDraft["capsules"];
  reply: DeliveryDraft["reply"];
  inlineReply?: boolean;
}

interface DurableSend {
  choiceReply?: DeliverySend["choiceReply"];
  target?: DeliverySend["target"];
  localAttempt?: DeliverySend["localAttempt"];
  id: string;
  content: BodyRef;
  sentAtMs: number;
  correlationId?: string;
  echo?: DurableEcho;
  matchedRow?: ChatSend["matchedRow"];
  matchedRowInStatus?: boolean;
  echoBoundary?: ChatSend["echoBoundary"];
  droppedUploads?: string[];
  dismissed?: boolean;
  status?: DurableStatus;
  remoteFailure?: DeliverySend["remoteFailure"];
  requestFailed?: boolean;
  requestError?: string;
  requestUncertain?: boolean;
  requestHadResponse?: boolean;
  admissionSettled?: boolean;
  wasHeld?: boolean;
  startedTurn?: boolean;
  startedAfterStop?: boolean;
  queueEdit?: DeliverySend["queueEdit"];
  retiredSendIds?: readonly string[];
  retriedAtMs?: number;
  settledAtMs?: number;
  autoResendCount?: number;
  autoResendable?: boolean;
  draft?: DurableDraft;
}

export const MAX_SETTLED_SENDS_PER_TAB = 64;
export const SETTLED_SEND_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface ChatSendDurableRecord {
  format: "codeterm.chat-send";
  version: 1;
  tabId: string;
  sendId: string;
  revision: number;
  order: number;
  retention?: "active" | "settled" | "tombstone";
  deleted?: true;
  bodies: string[];
  send?: DurableSend;
}

export interface ChatSendDurableTombstone extends Omit<ChatSendDurableRecord, "send" | "bodies" | "deleted"> {
  deleted: true;
  bodies: [];
}

export interface ChatSendDismissalMarker {
  format: "codeterm.chat-send-dismissal";
  version: 1;
  tabId: string;
  sendId: string;
  correlationId?: string;
  sentAtMs: number;
  revision: number;
  order: number;
  matchedRowKey?: string;
  echoKey?: string;
}

export interface ChatSendDismissalIdentity {
  id: string;
  correlationId?: string;
  sourceSessionId?: string;
  sourceMessageId?: string;
  sourceRecord?: NormalizedChatMessage["sourceRecord"];
  echoKey?: string;
}

const dismissalIdentityCache = new WeakMap<NormalizedChatMessage, ChatSendDismissalIdentity | null>();

export function encodeChatSend(tabId: string, send: DeliverySend, revision = 0, order = 0): ChatSendDurableRecord {
  const bodies: string[] = [];
  const body = (value: string) => {
    const found = bodies.indexOf(value);
    if (found >= 0) return found;
    bodies.push(value);
    return bodies.length - 1;
  };
  const status = send.status ? encodeStatus(send.status, body) : undefined;
  const draft = send.draft;
  const matchedRowInStatus = !!send.matchedRow && !!send.status?.matched_row
    && stableJson(send.matchedRow) === stableJson(send.status.matched_row);
  const encoded: DurableSend = {
    id: send.id,
    ...(send.choiceReply !== undefined ? { choiceReply: send.choiceReply } : {}),
    content: body(send.content),
    sentAtMs: send.sentAtMs,
    ...(send.target !== undefined ? { target: send.target } : {}),
    ...(send.correlationId !== undefined ? { correlationId: send.correlationId } : {}),
    ...(send.echo !== undefined ? { echo: { body: body(send.echo.content), timestampMs: send.echo.timestampMs } } : {}),
    ...(!matchedRowInStatus && send.matchedRow !== undefined ? { matchedRow: send.matchedRow } : {}),
    ...(matchedRowInStatus ? { matchedRowInStatus: true } : {}),
    ...(send.echoBoundary !== undefined ? { echoBoundary: send.echoBoundary } : {}),
    ...(send.localAttempt !== undefined ? { localAttempt: send.localAttempt } : {}),
    ...(send.droppedUploads !== undefined ? { droppedUploads: send.droppedUploads } : {}),
    ...(send.dismissed !== undefined ? { dismissed: send.dismissed } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(send.remoteFailure ? { remoteFailure: send.remoteFailure } : {}),
    ...(send.requestFailed !== undefined ? { requestFailed: send.requestFailed } : {}),
    ...(send.requestError !== undefined ? { requestError: send.requestError } : {}),
    ...(send.requestUncertain !== undefined ? { requestUncertain: send.requestUncertain } : {}),
    ...(send.requestHadResponse !== undefined ? { requestHadResponse: send.requestHadResponse } : {}),
    ...(send.admissionSettled !== undefined ? { admissionSettled: send.admissionSettled } : {}),
    ...(send.wasHeld !== undefined ? { wasHeld: send.wasHeld } : {}),
    ...(send.startedTurn !== undefined ? { startedTurn: send.startedTurn } : {}),
    ...(send.startedAfterStop !== undefined ? { startedAfterStop: send.startedAfterStop } : {}),
    ...(send.queueEdit !== undefined ? { queueEdit: send.queueEdit } : {}),
    ...(send.retiredSendIds?.length ? { retiredSendIds: send.retiredSendIds } : {}),
    ...(send.retriedAtMs !== undefined ? { retriedAtMs: send.retriedAtMs } : {}),
    ...(send.settledAtMs !== undefined ? { settledAtMs: send.settledAtMs } : {}),
    ...(typeof send.autoResendCount === "number" && send.autoResendCount > 0 ? { autoResendCount: send.autoResendCount } : {}),
    ...(send.autoResendable !== undefined ? { autoResendable: send.autoResendable } : {}),
    ...(draft !== undefined ? { draft: {
      text: body(draft.text),
      attachments: draft.attachments,
      recordedVoiceAttachments: draft.recordedVoiceAttachments,
      ...(draft.voiceTranscribing !== undefined ? { voiceTranscribing: draft.voiceTranscribing } : {}),
      capsules: draft.capsules as DurableDraft["capsules"],
      reply: draft.reply as DurableDraft["reply"],
      ...(draft.inlineReply !== undefined ? { inlineReply: draft.inlineReply } : {}),
    } } : {}),
  };
  return { format: "codeterm.chat-send", version: 1, tabId, sendId: send.id, revision, order,
    retention: chatSendRetention(send), bodies, send: encoded };
}

export function encodeChatSendForStorage(tabId: string, send: DeliverySend, revision = 0, order = 0): ChatSendDurableRecord {
  if (!send.dismissed || chatSendRetention(send) === "active") return encodeChatSend(tabId, send, revision, order);
  if (!send.choiceReply) return encodeChatSendTombstone(tabId, send.id, revision, order);
  // Dismissing a bubble must not offer its possibly delivered answer again after reload.
  return encodeChatSend(tabId, {
    id: send.id, correlationId: send.correlationId, content: "", sentAtMs: send.sentAtMs,
    dismissed: true, choiceReply: send.choiceReply, settledAtMs: send.settledAtMs, retriedAtMs: send.retriedAtMs,
    status: send.status ? { ...send.status, system_send: undefined } : undefined,
    requestFailed: send.requestFailed, requestUncertain: send.requestUncertain, requestError: send.requestError,
    requestHadResponse: send.requestHadResponse, admissionSettled: send.admissionSettled,
  }, revision, order);
}

export function encodeChatSendTombstone(tabId: string, sendId: string, revision = 0, order = 0): ChatSendDurableTombstone {
  return { format: "codeterm.chat-send", version: 1, tabId, sendId, revision, order,
    retention: "tombstone", deleted: true, bodies: [] };
}

export function encodeChatSendDismissalMarker(
  tabId: string, send: DeliverySend, revision = 0, order = 0,
): ChatSendDismissalMarker {
  const matchedRow = send.matchedRow ?? send.status?.matched_row;
  const hostSession = send.echoBoundary?.sourceSessionId;
  // The host keys its written row by the ledger send id, so that row identifies the send before any evidence.
  const matchedRowKey = dismissalMatchedRowKey(matchedRow)
    ?? (send.status?.send_id && hostSession ? JSON.stringify([hostSession, send.status.send_id]) : undefined);
  return {
    format: "codeterm.chat-send-dismissal",
    version: 1,
    tabId,
    sendId: send.id,
    ...(send.correlationId !== undefined ? { correlationId: send.correlationId } : {}),
    sentAtMs: send.sentAtMs,
    revision,
    order,
    ...(matchedRowKey ? { matchedRowKey } : {}),
    ...(!matchedRow && !matchedRowKey && send.echo !== undefined ? { echoKey: chatSendEchoKey(send.echo) } : {}),
  };
}

export function chatSendEchoKey(echo: ChatSend["echo"]): string {
  const content = echo ? normalizeChatText(echo.content).toLowerCase() : "";
  return JSON.stringify([echo?.timestampMs ?? null, fingerprint(content)]);
}

export function dismissalMatchedRowKey(matchedRow: ChatSend["matchedRow"] | undefined): string | undefined {
  if (!matchedRow) return;
  const record = matchedRow.source.record;
  if (record.kind === "jsonl") return JSON.stringify([matchedRow.source.source_session_id,
    "jsonl", record.incarnation, record.record_start, record.record_row]);
  if (matchedRow.source.record.kind !== "structured"
    || matchedRow.source.record.thread_id !== matchedRow.source.source_session_id) return;
  return JSON.stringify([matchedRow.source.source_session_id, matchedRow.source.record.item_id]);
}

export function chatSendDismissalIdentity(row: NormalizedChatMessage): ChatSendDismissalIdentity | null {
  if (dismissalIdentityCache.has(row)) return dismissalIdentityCache.get(row) ?? null;
  if ((row.type !== "user" && row.type !== "local_command") || row.inheritedFromSessionId != null) {
    dismissalIdentityCache.set(row, null);
    return null;
  }
  const identity = {
    id: row.id,
    ...(row.correlationId !== undefined ? { correlationId: row.correlationId } : {}),
    ...(row.sourceSessionId !== undefined ? { sourceSessionId: row.sourceSessionId } : {}),
    ...(row.sourceMessageId !== undefined ? { sourceMessageId: row.sourceMessageId } : {}),
    ...(row.sourceRecord !== undefined ? { sourceRecord: row.sourceRecord } : {}),
    echoKey: chatSendEchoKey({ content: row.content, timestampMs: timestampMs(row.timestamp) }),
  };
  dismissalIdentityCache.set(row, identity);
  return identity;
}

export function chatSendDismissalMatchesIdentity(
  marker: ChatSendDismissalMarker, identity: ChatSendDismissalIdentity,
): boolean {
  if (marker.sendId === identity.id || (marker.correlationId != null && marker.correlationId === identity.correlationId)) return true;
  if (marker.matchedRowKey && chatSendDismissalMatchedRowKeys(identity).includes(marker.matchedRowKey)) return true;
  return marker.echoKey != null && marker.echoKey === identity.echoKey;
}

export function chatSendDismissalMatchedRowKeys(identity: ChatSendDismissalIdentity): string[] {
  if (!identity.sourceSessionId) return [];
  if (identity.sourceRecord?.kind === "jsonl") return [dismissalMatchedRowKey({ ordinal: 1,
    source: { source_session_id: identity.sourceSessionId, record: identity.sourceRecord } })!];
  return [...new Set([identity.id, identity.sourceMessageId]
    .filter((id): id is string => typeof id === "string")
    .map((id) => JSON.stringify([identity.sourceSessionId, id])))];
}

export function sameChatSendDismissalMarker(
  left: ChatSendDismissalMarker, right: ChatSendDismissalMarker,
): boolean {
  return left.tabId === right.tabId && left.sendId === right.sendId
    && left.correlationId === right.correlationId && left.sentAtMs === right.sentAtMs
    && left.matchedRowKey === right.matchedRowKey && left.echoKey === right.echoKey;
}

export function mergeChatSendDismissalMarker(
  current: ChatSendDismissalMarker | undefined, next: ChatSendDismissalMarker,
): ChatSendDismissalMarker {
  if (!current) return next;
  const matchedRowKey = next.matchedRowKey ?? current.matchedRowKey;
  const echoKey = matchedRowKey ? undefined : next.echoKey ?? current.echoKey;
  return {
    ...current,
    correlationId: next.correlationId ?? current.correlationId,
    matchedRowKey,
    echoKey,
    revision: Math.max(current.revision, next.revision),
    order: Math.min(current.order, next.order),
  };
}

function fingerprint(value: string): string {
  const hashes = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    hashes[0] = Math.imul(hashes[0]! ^ unit, 0x01000193);
    hashes[1] = Math.imul(hashes[1]! ^ (unit + index), 0x01000193);
    hashes[2] = Math.imul(hashes[2]! ^ (unit ^ Math.imul(index + 1, 0x45d9f3b)), 0x01000193);
    hashes[3] = Math.imul(hashes[3]! ^ (unit + Math.imul(index + 1, 0x27d4eb2d)), 0x01000193);
  }
  return hashes.map((hash) => avalanche32(hash).toString(16).padStart(8, "0")).join("");
}

function avalanche32(value: number): number {
  let hash = value ^ (value >>> 16);
  hash = Math.imul(hash, 0x7feb352d);
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b);
  return (hash ^ (hash >>> 16)) >>> 0;
}

export function isChatSendDismissalMarker(value: unknown): value is ChatSendDismissalMarker {
  if (!value || typeof value !== "object") return false;
  const marker = value as Partial<ChatSendDismissalMarker>;
  return marker.format === "codeterm.chat-send-dismissal" && marker.version === 1
    && typeof marker.tabId === "string" && typeof marker.sendId === "string"
    && typeof marker.sentAtMs === "number" && Number.isSafeInteger(marker.revision) && (marker.revision ?? -1) >= 0
    && Number.isSafeInteger(marker.order) && (marker.order ?? -1) >= 0
    && (marker.correlationId === undefined || typeof marker.correlationId === "string")
    && (marker.matchedRowKey === undefined || typeof marker.matchedRowKey === "string")
    && (marker.echoKey === undefined || typeof marker.echoKey === "string");
}

export function chatSendRetention(send: DeliverySend): "active" | "settled" {
  if (send.status?.state === "held" || send.status?.state === "written") return "active";
  // Retention is a durable storage property, so the in-memory `restored` flag must not diverge from IndexedDB.
  const state = deliveryState(send.restored ? { ...send, restored: undefined } : send);
  if (state === "delivered" || state === "uncertain" || state === "failed") return "settled";
  if (send.dismissed) return "settled";
  return "active";
}

export function settledSendTimestampMs(
  send: Pick<DeliverySend, "sentAtMs" | "retriedAtMs" | "settledAtMs">,
): number {
  if (typeof send.settledAtMs === "number" && Number.isFinite(send.settledAtMs)) return send.settledAtMs;
  const retried = typeof send.retriedAtMs === "number" && Number.isFinite(send.retriedAtMs) ? send.retriedAtMs : 0;
  return Math.max(send.sentAtMs, retried);
}

export function isSettledSendExpired(send: DeliverySend, nowMs: number): boolean {
  return chatSendRetention(send) === "settled"
    && nowMs - settledSendTimestampMs(send) >= SETTLED_SEND_MAX_AGE_MS;
}

export function isSettledRecordExpired(record: ChatSendDurableRecord, nowMs: number): boolean {
  return !record.deleted && record.retention === "settled" && record.send != null
    && nowMs - settledSendTimestampMs(record.send) >= SETTLED_SEND_MAX_AGE_MS;
}

export function retainChatSends(
  sends: readonly DeliverySend[],
  nowMs: number,
  maxSettled = MAX_SETTLED_SENDS_PER_TAB,
): readonly DeliverySend[] {
  const active = sends.filter((send) => chatSendRetention(send) === "active");
  const settled = sends
    .filter((send) => chatSendRetention(send) === "settled" && !isSettledSendExpired(send, nowMs))
    .slice(-maxSettled);
  const retainedIds = new Set([...active, ...settled].map((send) => send.id));
  return sends.filter((send) => retainedIds.has(send.id));
}

export function stampSettledSends(
  previous: readonly DeliverySend[],
  next: readonly DeliverySend[],
  nowMs: number,
): readonly DeliverySend[] {
  const priorById = new Map(previous.map((send) => [send.id, send]));
  return next.map((send) => {
    if (chatSendRetention(send) === "active") {
      if (send.settledAtMs === undefined) return send;
      const { settledAtMs: _cleared, ...active } = send;
      return active;
    }
    if (send.settledAtMs !== undefined) return send;
    const prior = priorById.get(send.id);
    if (prior && chatSendRetention(prior) === "settled") {
      return prior.settledAtMs !== undefined ? { ...send, settledAtMs: prior.settledAtMs } : send;
    }
    return { ...send, settledAtMs: send.restored ? settledSendTimestampMs(send) : nowMs };
  });
}

export function decodeChatSend(record: ChatSendDurableRecord): DeliverySend | null {
  if (!isDurableRecord(record) || record.deleted || !record.send) return null;
  try {
    const value = record.send;
    const content = readBody(record, value.content);
    if (content === null || value.id !== record.sendId || typeof value.sentAtMs !== "number") return null;
    const status = value.status ? decodeStatus(record.tabId, record, value.status) : undefined;
    if (!status && !content && !value.draft && !value.echo
      && value.correlationId?.startsWith("runtime-envelope:inbound-")) return null;
    const matchedRow = value.matchedRowInStatus ? status?.matched_row : value.matchedRow;
    const draftText = value.draft ? readBody(record, value.draft.text) : null;
    if (value.draft && draftText === null) return null;
    return {
      id: value.id,
      ...(value.choiceReply && typeof value.choiceReply.questionId === "string" && typeof value.choiceReply.key === "string" && typeof value.choiceReply.label === "string" ? { choiceReply: value.choiceReply } : {}),
      content,
      sentAtMs: value.sentAtMs,
      ...(value.target !== undefined ? { target: value.target } : {}),
      ...(value.correlationId !== undefined ? { correlationId: value.correlationId } : {}),
      ...(value.echo !== undefined ? { echo: { content: readRequiredBody(record, value.echo.body), timestampMs: value.echo.timestampMs } } : {}),
      ...(matchedRow !== undefined ? { matchedRow } : {}),
      ...(value.echoBoundary !== undefined ? { echoBoundary: value.echoBoundary } : {}),
      ...(value.localAttempt !== undefined ? { localAttempt: value.localAttempt } : {}),
      ...(value.droppedUploads !== undefined ? { droppedUploads: value.droppedUploads } : {}),
      ...(value.dismissed !== undefined ? { dismissed: value.dismissed } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(value.remoteFailure ? { remoteFailure: value.remoteFailure } : {}),
      ...(value.requestFailed !== undefined ? { requestFailed: value.requestFailed } : {}),
      ...(value.requestError !== undefined ? { requestError: value.requestError } : {}),
      ...(value.requestUncertain !== undefined ? { requestUncertain: value.requestUncertain } : {}),
      ...(value.requestHadResponse !== undefined ? { requestHadResponse: value.requestHadResponse } : {}),
      ...(value.admissionSettled !== undefined ? { admissionSettled: value.admissionSettled } : {}),
      ...(value.wasHeld !== undefined ? { wasHeld: value.wasHeld } : {}),
      ...(value.startedTurn !== undefined ? { startedTurn: value.startedTurn } : {}),
      ...(value.startedAfterStop !== undefined ? { startedAfterStop: value.startedAfterStop } : {}),
      ...(value.queueEdit !== undefined ? { queueEdit: value.queueEdit } : {}),
      ...(Array.isArray(value.retiredSendIds) && value.retiredSendIds.length
        ? { retiredSendIds: value.retiredSendIds.filter((entry): entry is string => typeof entry === "string") } : {}),
      ...(typeof value.retriedAtMs === "number" ? { retriedAtMs: value.retriedAtMs } : {}),
      ...(typeof value.settledAtMs === "number" ? { settledAtMs: value.settledAtMs } : {}),
      ...(typeof value.autoResendCount === "number" && value.autoResendCount > 0 ? { autoResendCount: value.autoResendCount } : {}),
      ...(value.autoResendable !== undefined ? { autoResendable: value.autoResendable } : {}),
      ...(value.draft !== undefined ? { draft: {
        text: draftText!,
        attachments: value.draft.attachments,
        recordedVoiceAttachments: value.draft.recordedVoiceAttachments,
        ...(value.draft.voiceTranscribing !== undefined ? { voiceTranscribing: value.draft.voiceTranscribing } : {}),
        capsules: value.draft.capsules,
        reply: value.draft.reply,
        ...(value.draft.inlineReply !== undefined ? { inlineReply: value.draft.inlineReply } : {}),
      } } : {}),
    };
  } catch {
    return null;
  }
}

export function mergeChatSendRecord(
  current: DeliverySend | undefined,
  previous: DeliverySend | undefined,
  next: DeliverySend,
): DeliverySend {
  if (!current) return next;
  const retry = previous != null && previous.correlationId === current.correlationId
    && previous.correlationId !== next.correlationId
    && deliveryState(current) === "failed"
    && !current.status?.system_send
    && !next.status?.system_send;
  let merged: DeliverySend = { ...current };
  if (current.choiceReply ?? next.choiceReply) merged.choiceReply = current.choiceReply ?? next.choiceReply;
  if (retry) {
    merged = {
      ...merged,
      correlationId: next.correlationId,
      status: next.status,
      echo: next.echo,
      echoBoundary: next.echoBoundary,
      wasHeld: next.wasHeld,
      startedTurn: next.startedTurn,
      startedAfterStop: next.startedAfterStop,
      matchedRow: next.matchedRow,
      remoteFailure: next.remoteFailure,
      requestFailed: next.requestFailed,
      requestError: next.requestError,
      requestUncertain: next.requestUncertain,
      requestHadResponse: next.requestHadResponse,
      admissionSettled: next.admissionSettled,
      queueEdit: next.queueEdit,
      retiredSendIds: next.retiredSendIds,
      retriedAtMs: next.retriedAtMs,
      settledAtMs: next.settledAtMs,
      autoResendable: next.autoResendable,
    };
  }
  const patch = <K extends keyof DeliverySend>(key: K) => {
    if (retry && ["correlationId", "status", "echoBoundary", "wasHeld", "startedTurn", "startedAfterStop", "matchedRow", "remoteFailure", "requestFailed", "requestError", "requestUncertain", "requestHadResponse", "admissionSettled", "queueEdit", "retiredSendIds", "retriedAtMs", "settledAtMs", "autoResendable"].includes(key)) return;
    if (previous && sameValue(previous[key], next[key])) return;
    if (previous && !sameValue(current[key], previous[key])) return;
    (merged as DeliverySend)[key] = next[key] as DeliverySend[K];
  };
  for (const key of ["content", "sentAtMs", "target", "echoBoundary", "localAttempt", "droppedUploads", "remoteFailure", "requestFailed", "requestError", "requestUncertain", "requestHadResponse", "admissionSettled", "wasHeld", "startedTurn", "startedAfterStop", "queueEdit", "retiredSendIds", "retriedAtMs", "autoResendable", "draft"] as const) patch(key);
  if (!retry) patch("correlationId");
  if (!retry) patch("matchedRow");
  if (current.echo == null && next.echo != null && deliveryState(current) !== "failed"
    && (!previous || previous.echo == null || sameValue(current.echo, previous.echo))) merged.echo = next.echo;
  else if (previous?.echo != null && next.echo == null && sameValue(current.echo, previous.echo)) merged.echo = undefined;
  if (next.status) {
    const statusCorrelation = next.status.correlationId;
    const sameSendId = Boolean(merged.status?.send_id && merged.status.send_id === next.status.send_id);
    if (statusCorrelation == null || statusCorrelation === merged.correlationId || sameSendId) {
      merged = applyDeliveryStatus(merged, next.status);
    }
  } else if (previous?.status && !sameValue(previous.status, next.status)
    && sameValue(current.status, previous.status) && current.status?.state === "failed") {
    merged.status = undefined;
  }
  const maxAutoResend = Math.max(current.autoResendCount ?? 0, next.autoResendCount ?? 0);
  merged.autoResendCount = maxAutoResend > 0 ? maxAutoResend : undefined;
  if (current.ownedLocally || next.ownedLocally) merged.ownedLocally = true;
  if (next.dismissed === true || current.dismissed === true) merged.dismissed = true;
  if (chatSendRetention(merged) === "active") merged.settledAtMs = undefined;
  else merged.settledAtMs = current.settledAtMs ?? next.settledAtMs;
  return merged;
}

export function orderChatSendRecords(records: readonly ChatSendDurableRecord[]): ChatSendDurableRecord[] {
  return [...records].sort((left, right) => left.order - right.order);
}

export function sameDurableSend(left: DeliverySend, right: DeliverySend): boolean {
  const leftRecord = encodeChatSend("same", left);
  const rightRecord = encodeChatSend("same", right);
  return stableJson({ bodies: leftRecord.bodies, send: leftRecord.send })
    === stableJson({ bodies: rightRecord.bodies, send: rightRecord.send });
}

export function sameDurableRecord(left: ChatSendDurableRecord, right: ChatSendDurableRecord): boolean {
  const normalize = (record: ChatSendDurableRecord) => ({
    format: record.format,
    version: record.version,
    tabId: record.tabId,
    sendId: record.sendId,
    order: record.order,
    retention: record.retention,
    deleted: record.deleted,
    bodies: record.bodies,
    send: record.send,
  });
  return stableJson(normalize(left)) === stableJson(normalize(right));
}

export function durableRecordByteLength(record: ChatSendDurableRecord): number {
  return new TextEncoder().encode(JSON.stringify(record)).byteLength;
}

export function isDurableRecord(value: unknown): value is ChatSendDurableRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<ChatSendDurableRecord>;
  return record.format === "codeterm.chat-send" && record.version === 1
    && typeof record.tabId === "string" && typeof record.sendId === "string"
    && Number.isSafeInteger(record.revision) && (record.revision ?? -1) >= 0
    && Number.isSafeInteger(record.order) && (record.order ?? -1) >= 0
    && (record.retention === undefined || record.retention === "active"
      || record.retention === "settled" || record.retention === "tombstone")
    && Array.isArray(record.bodies) && record.bodies.every((item) => typeof item === "string")
    && (record.deleted === true
      ? record.send === undefined && record.bodies.length === 0
      : !!record.send && typeof record.send === "object");
}

function encodeStatus(status: ChatSendStatus, body: (value: string) => BodyRef): DurableStatus {
  const { tab_id: _tabId, system_send: systemSend, ...fields } = status;
  return {
    ...fields,
    ...(systemSend !== undefined ? { system_send: {
      body: body(systemSend.content),
      sent_at_ms: systemSend.sent_at_ms,
      ...(systemSend.runtime_source_item_id ? { runtime_source_item_id: systemSend.runtime_source_item_id } : {}),
      ...(systemSend.placement ? { placement: systemSend.placement } : {}),
      ...(systemSend.segments?.length ? { segments: systemSend.segments } : {}),
      ...(systemSend.segments_version !== undefined ? { segments_version: systemSend.segments_version } : {}),
    } } : {}),
  };
}

function decodeStatus(tabId: string, record: ChatSendDurableRecord, status: DurableStatus): ChatSendStatus {
  const { system_send: systemSend, ...fields } = status;
  return {
    ...fields,
    tab_id: tabId,
    ...(systemSend !== undefined ? { system_send: {
      content: readRequiredBody(record, systemSend.body),
      sent_at_ms: systemSend.sent_at_ms,
      ...(systemSend.runtime_source_item_id ? { runtime_source_item_id: systemSend.runtime_source_item_id } : {}),
      ...(systemSend.placement ? { placement: systemSend.placement } : {}),
      ...(systemSend.segments?.length ? { segments: systemSend.segments } : {}),
      ...(systemSend.segments_version !== undefined ? { segments_version: systemSend.segments_version } : {}),
    } } : {}),
  };
}

function readBody(record: ChatSendDurableRecord, ref: BodyRef): string | null {
  return Number.isSafeInteger(ref) && ref >= 0 && ref < record.bodies.length ? record.bodies[ref] : null;
}

function readRequiredBody(record: ChatSendDurableRecord, ref: BodyRef): string {
  const value = readBody(record, ref);
  if (value === null) throw new Error("Invalid chat send body reference");
  return value;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sameValue(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right);
}
