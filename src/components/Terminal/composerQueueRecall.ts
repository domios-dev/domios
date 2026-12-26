import { splitReplyAttachment } from "@codeterm/chat-core";
import { deliveryState, type DeliverySend } from "./chatDeliveryModel";
import type { ChatSendStatus } from "./chatSendStatus";
import { EMPTY_CAPSULES, type CapsuleRegistry } from "./composerCapsules";
import type { QueuedSendItem } from "./composerQueueModel";
import type { ComposerReply } from "./composerReply";

export interface TrackedQueuedDraft {
  text: string;
  capsules: CapsuleRegistry;
  attachments: string[];
  voice: string[];
  reply: ComposerReply | null;
}

export interface QueuedTakeBackGate {
  composerActive: boolean;
  queueEditable: boolean;
  composerEmpty: boolean;
  pickerOpen: boolean;
  mentionPickerOpen: boolean;
  composing: boolean;
  hasModifier: boolean;
  repeat: boolean;
  remoteOffline: boolean;
}

export interface QueuedTakeBackInput {
  queueItems: readonly QueuedSendItem[];
  claimedSendIds?: readonly string[];
  sends: readonly DeliverySend[];
  hostStatuses?: readonly ChatSendStatus[];
  queueEditable: boolean;
  composerEmpty: boolean;
  queueFresh?: boolean;
}

export type QueuedTakeBackDecision =
  | { kind: "none" }
  | { kind: "refresh_queue"; send: DeliverySend }
  | { kind: "cancel"; item: QueuedSendItem; send: DeliverySend };

export interface RestoredQueuedDraft {
  text: string;
  capsules: CapsuleRegistry;
  attachments: string[];
  voice: string[];
  reply: ComposerReply | null;
  fromSentContent: boolean;
}

export function canTriggerQueuedTakeBack(gate: QueuedTakeBackGate): boolean {
  return gate.composerActive
    && gate.queueEditable
    && gate.composerEmpty
    && !gate.pickerOpen
    && !gate.mentionPickerOpen
    && !gate.composing
    && !gate.hasModifier
    && !gate.repeat
    && !gate.remoteOffline;
}

function isCancelledStatus(status: ChatSendStatus | undefined): boolean {
  return status?.state === "failed" && status.error === "user_cancelled_queued_send";
}

function matchesQueueItem(send: DeliverySend, item: QueuedSendItem): boolean {
  if (send.status?.send_id && send.status.send_id === item.sendId) return true;
  return send.correlationId != null && send.correlationId === item.correlationId;
}

function isNewerLocalSend(candidate: DeliverySend, candidateIndex: number, best: DeliverySend, bestIndex: number): boolean {
  if (candidate.status && best.status && candidate.status.ledger_id === best.status.ledger_id) {
    if (candidate.status.sequence !== best.status.sequence) return candidate.status.sequence > best.status.sequence;
  }
  const candidateAt = candidate.retriedAtMs ?? candidate.sentAtMs;
  const bestAt = best.retriedAtMs ?? best.sentAtMs;
  return candidateAt > bestAt || (candidateAt === bestAt && candidateIndex > bestIndex);
}

function hasFullLocalContent(send: DeliverySend, tracked?: TrackedQueuedDraft): boolean {
  if (tracked) {
    return Boolean(tracked.text.length > 0 || tracked.attachments.length > 0 || tracked.voice.length > 0 || tracked.reply !== null);
  }
  if (send.draft) {
    return Boolean(send.draft.text.length > 0 || send.draft.attachments.length > 0 || send.draft.recordedVoiceAttachments.length > 0 || send.draft.reply !== null);
  }
  return send.content.trim().length > 0;
}

function hasNewerHostPersonSend(
  target: DeliverySend,
  targetHostStatus: ChatSendStatus | undefined,
  hostStatuses: readonly ChatSendStatus[],
  dismissedIds: ReadonlySet<string>,
  dismissedCorrelations: ReadonlySet<string>,
): boolean {
  const ownStatus = targetHostStatus ?? target.status;
  if (!ownStatus) return false;
  for (const status of hostStatuses) {
    if (status.system_send || isCancelledStatus(status)) continue;
    if (status.send_id === ownStatus.send_id) continue;
    if (target.correlationId && status.correlationId === target.correlationId) continue;
    if (dismissedIds.has(status.send_id) || (status.correlationId && dismissedCorrelations.has(status.correlationId))) continue;
    if (status.ledger_id === ownStatus.ledger_id && status.sequence > ownStatus.sequence) return true;
  }
  return false;
}

export function decideQueuedTakeBack(
  { queueItems, claimedSendIds = [], sends, hostStatuses = [], queueEditable, composerEmpty, queueFresh = false }: QueuedTakeBackInput,
  trackedByCorrelation?: ReadonlyMap<string, TrackedQueuedDraft>,
): QueuedTakeBackDecision {
  if (!queueEditable || !composerEmpty) return { kind: "none" };

  const dismissedIds = new Set<string>();
  const dismissedCorrelations = new Set<string>();
  let newestLocal: DeliverySend | undefined;
  let newestIndex = -1;

  for (let index = 0; index < sends.length; index++) {
    const send = sends[index];
    if (send.dismissed || isCancelledStatus(send.status)) {
      if (send.status?.send_id) dismissedIds.add(send.status.send_id);
      if (send.correlationId) dismissedCorrelations.add(send.correlationId);
      continue;
    }
    if (send.status?.system_send) continue;
    if (!newestLocal || isNewerLocalSend(send, index, newestLocal, newestIndex)) {
      newestLocal = send;
      newestIndex = index;
    }
  }

  if (!newestLocal) return { kind: "none" };

  const tracked = newestLocal.correlationId ? trackedByCorrelation?.get(newestLocal.correlationId) : undefined;
  if (!hasFullLocalContent(newestLocal, tracked)) return { kind: "none" };

  const matchedQueueIndex = queueItems.findIndex(item => matchesQueueItem(newestLocal!, item));
  const matchedItem = matchedQueueIndex >= 0 ? queueItems[matchedQueueIndex] : undefined;

  if (matchedItem && matchedQueueIndex !== queueItems.length - 1) return { kind: "none" };

  const targetHostStatus = hostStatuses.find(status =>
    (matchedItem && status.send_id === matchedItem.sendId)
    || (newestLocal!.status?.send_id && status.send_id === newestLocal!.status.send_id)
    || (newestLocal!.correlationId != null && status.correlationId === newestLocal!.correlationId),
  );

  if (hasNewerHostPersonSend(newestLocal, targetHostStatus, hostStatuses, dismissedIds, dismissedCorrelations)) {
    return { kind: "none" };
  }

  const targetSendId = matchedItem?.sendId ?? targetHostStatus?.send_id ?? newestLocal.status?.send_id;
  if (targetSendId && claimedSendIds.includes(targetSendId)) return { kind: "none" };

  if (targetHostStatus && targetHostStatus.state !== "held") return { kind: "none" };
  if (newestLocal.status && newestLocal.status.state !== "held") return { kind: "none" };
  const state = deliveryState(newestLocal);
  if (state === "delivered" || state === "failed" || state === "uncertain") return { kind: "none" };

  if (matchedItem) {
    return { kind: "cancel", item: matchedItem, send: newestLocal };
  }

  // Host admission emits chat-send-status("held") without chat-send-queue-changed; read the queue once before cancelling.
  if (!queueFresh && (newestLocal.status?.state === "held" || targetHostStatus?.state === "held")) {
    return { kind: "refresh_queue", send: newestLocal };
  }

  return { kind: "none" };
}

export function joinPrependedDraft(restored: string, typed: string): string {
  if (!restored) return typed;
  if (!typed) return restored;
  return /\s$/.test(restored) || /^\s/.test(typed) ? `${restored}${typed}` : `${restored}\n${typed}`;
}

export function reconstructRestoredDraft(send: DeliverySend, tracked?: TrackedQueuedDraft): RestoredQueuedDraft {
  if (tracked) {
    return {
      text: tracked.text + (send.queueEdit?.appended ?? ""),
      capsules: tracked.capsules,
      attachments: [...tracked.attachments],
      voice: [...tracked.voice],
      reply: tracked.reply,
      fromSentContent: false,
    };
  }
  if (send.draft) {
    return {
      text: send.draft.text,
      capsules: send.draft.capsules,
      attachments: [...send.draft.attachments],
      voice: [...send.draft.recordedVoiceAttachments],
      reply: send.draft.reply,
      fromSentContent: false,
    };
  }
  const { reply: replyAttachment, text } = splitReplyAttachment(send.content);
  const reply: ComposerReply | null = replyAttachment
    ? {
        label: replyAttachment.label ?? "",
        excerpt: replyAttachment.excerpt ?? "",
        ref: replyAttachment.reply ?? "",
        path: replyAttachment.path,
      }
    : null;
  return {
    text,
    capsules: EMPTY_CAPSULES,
    attachments: [],
    voice: [],
    reply,
    fromSentContent: true,
  };
}
