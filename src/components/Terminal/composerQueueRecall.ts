import { splitReplyAttachment } from "@codeterm/chat-core";
import { editFrontendDraft, frontendSignals } from "../../lib/frontendUpdate/appState";
import type { DraftPersistence } from "../../lib/frontendUpdate/draftPersistence";
import { hasComposerDraft, readComposerDraft } from "../../lib/frontendUpdate/drafts";
import { deliveryState, type DeliverySend } from "./chatDeliveryModel";
import type { ChatSendStatus } from "./chatSendStatus";
import {
  absorbContentCapsules,
  adoptRestoredCapsules,
  capsulesForPaths,
  decodeCapsuleRegistry,
  EMPTY_CAPSULES,
  encodeCapsuleRegistry,
  type CapsuleRegistry,
} from "./composerCapsules";
import type { QueuedSendItem } from "./composerQueueModel";
import {
  decodeComposerReply,
  encodeComposerReply,
  inlineReplyText,
  replyMarker,
  sameComposerReply,
  withInlineReply,
  withReplyMarker,
  type ComposerReply,
} from "./composerReply";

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

export interface ExpectedTakeBackTarget {
  id: string;
  correlationId?: string;
  sendId?: string;
}

export interface QueuedTakeBackInput {
  queueItems: readonly QueuedSendItem[];
  claimedSendIds?: readonly string[];
  sends: readonly DeliverySend[];
  hostStatuses?: readonly ChatSendStatus[];
  queueEditable: boolean;
  composerEmpty: boolean;
  queueFresh?: boolean;
  expectedTarget?: ExpectedTakeBackTarget;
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
  const candidateAt = candidate.retriedAtMs ?? candidate.sentAtMs;
  const bestAt = best.retriedAtMs ?? best.sentAtMs;
  return candidateAt > bestAt || (candidateAt === bestAt && candidateIndex > bestIndex);
}

function matchesExpectedTarget(send: DeliverySend, expected: ExpectedTakeBackTarget): boolean {
  if (send.id !== expected.id) return false;
  if (expected.correlationId !== undefined && send.correlationId !== expected.correlationId) return false;
  if (expected.sendId !== undefined && send.status?.send_id && send.status.send_id !== expected.sendId) return false;
  return true;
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

function hasNewerForeignHostSend(
  targetHostStatus: ChatSendStatus | undefined,
  target: DeliverySend,
  hostStatuses: readonly ChatSendStatus[],
  knownLocalSendIds: ReadonlySet<string>,
  knownLocalCorrelations: ReadonlySet<string>,
): boolean {
  const ownStatus = targetHostStatus ?? target.status;
  if (!ownStatus) return false;
  for (const status of hostStatuses) {
    if (status.system_send || isCancelledStatus(status)) continue;
    if (status.send_id === ownStatus.send_id) continue;
    if (knownLocalSendIds.has(status.send_id)) continue;
    if (status.correlationId && knownLocalCorrelations.has(status.correlationId)) continue;
    if (status.ledger_id === ownStatus.ledger_id && status.sequence > ownStatus.sequence) return true;
  }
  return false;
}

export function decideQueuedTakeBack(
  { queueItems, claimedSendIds = [], sends, hostStatuses = [], queueEditable, composerEmpty, queueFresh = false, expectedTarget }: QueuedTakeBackInput,
  trackedByCorrelation?: ReadonlyMap<string, TrackedQueuedDraft>,
): QueuedTakeBackDecision {
  if (!queueEditable || !composerEmpty) return { kind: "none" };

  const knownLocalSendIds = new Set<string>();
  const knownLocalCorrelations = new Set<string>();
  let newestLocal: DeliverySend | undefined;
  let newestIndex = -1;

  for (let index = 0; index < sends.length; index++) {
    const send = sends[index];
    if (send.status?.send_id) knownLocalSendIds.add(send.status.send_id);
    if (send.correlationId) knownLocalCorrelations.add(send.correlationId);
    if (send.dismissed || isCancelledStatus(send.status)) continue;
    if (send.status?.system_send) continue;
    if (!newestLocal || isNewerLocalSend(send, index, newestLocal, newestIndex)) {
      newestLocal = send;
      newestIndex = index;
    }
  }

  if (!newestLocal) return { kind: "none" };
  if (expectedTarget && !matchesExpectedTarget(newestLocal, expectedTarget)) return { kind: "none" };

  const tracked = newestLocal.correlationId ? trackedByCorrelation?.get(newestLocal.correlationId) : undefined;
  if (!hasFullLocalContent(newestLocal, tracked)) return { kind: "none" };

  const matchedQueueIndex = queueItems.findIndex(item => matchesQueueItem(newestLocal!, item));
  const matchedItem = matchedQueueIndex >= 0 ? queueItems[matchedQueueIndex] : undefined;

  if (matchedItem) {
    const hasNewerForeignQueued = queueItems.slice(matchedQueueIndex + 1).some(
      item => !knownLocalSendIds.has(item.sendId) && !knownLocalCorrelations.has(item.correlationId),
    );
    if (hasNewerForeignQueued) return { kind: "none" };
  }

  const targetHostStatus = hostStatuses.find(status =>
    (matchedItem && status.send_id === matchedItem.sendId)
    || (newestLocal!.status?.send_id && status.send_id === newestLocal!.status.send_id)
    || (newestLocal!.correlationId != null && status.correlationId === newestLocal!.correlationId),
  );

  if (hasNewerForeignHostSend(targetHostStatus, newestLocal, hostStatuses, knownLocalSendIds, knownLocalCorrelations)) {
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

export function combineDisplacedReply(
  restoredText: string,
  restoredReply: ComposerReply | null,
  existingReply: ComposerReply | null,
): { text: string; reply: ComposerReply | null; displacedQuoteMarker: string | null } {
  if (!restoredReply) return { text: restoredText, reply: existingReply, displacedQuoteMarker: null };
  if (!existingReply || sameComposerReply(existingReply, restoredReply)) {
    return { text: restoredText, reply: existingReply ?? restoredReply, displacedQuoteMarker: null };
  }
  if (restoredReply.path) {
    return { text: restoredText, reply: existingReply, displacedQuoteMarker: replyMarker(restoredReply) };
  }
  return {
    text: withInlineReply(inlineReplyText(restoredReply), restoredText),
    reply: existingReply,
    displacedQuoteMarker: null,
  };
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

export interface PendingTakeBack {
  sendId: string;
  correlationId: string;
  version: number;
  draft: RestoredQueuedDraft;
}

export function takeBackScope(tabId: string): string {
  return `tab-session-chat-takeback:${tabId}`;
}

export function encodePendingTakeBack(pending: PendingTakeBack): string {
  return JSON.stringify({
    sendId: pending.sendId,
    correlationId: pending.correlationId,
    version: pending.version,
    draft: {
      text: pending.draft.text,
      capsules: encodeCapsuleRegistry(pending.draft.capsules),
      attachments: pending.draft.attachments,
      voice: pending.draft.voice,
      reply: encodeComposerReply(pending.draft.reply),
      fromSentContent: pending.draft.fromSentContent,
    },
  });
}

export function decodePendingTakeBack(raw: string): PendingTakeBack | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<{
      sendId: unknown;
      correlationId: unknown;
      version: unknown;
      draft: Partial<{
        text: unknown;
        capsules: unknown;
        attachments: unknown;
        voice: unknown;
        reply: unknown;
        fromSentContent: unknown;
      }>;
    }>;
    if (typeof parsed.sendId !== "string" || !parsed.sendId
      || typeof parsed.correlationId !== "string" || !parsed.correlationId
      || typeof parsed.version !== "number" || !Number.isInteger(parsed.version) || parsed.version < 0
      || !parsed.draft || typeof parsed.draft.text !== "string") {
      return null;
    }
    const stringArray = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
    return {
      sendId: parsed.sendId,
      correlationId: parsed.correlationId,
      version: parsed.version,
      draft: {
        text: parsed.draft.text,
        capsules: typeof parsed.draft.capsules === "string" ? decodeCapsuleRegistry(parsed.draft.capsules) : EMPTY_CAPSULES,
        attachments: stringArray(parsed.draft.attachments),
        voice: stringArray(parsed.draft.voice),
        reply: typeof parsed.draft.reply === "string" ? decodeComposerReply(parsed.draft.reply) : null,
        fromSentContent: parsed.draft.fromSentContent === true,
      },
    };
  } catch {
    return null;
  }
}

function readSavedScope(persistence: DraftPersistence, scope: string): string {
  if (persistence.isUnsaved(scope)) return persistence.records.get(scope) ?? "";
  const drafts = frontendSignals.checkpointView().drafts;
  return hasComposerDraft(drafts, scope) ? readComposerDraft(drafts, scope) : persistence.records.get(scope) ?? "";
}

function writeSavedScope(persistence: DraftPersistence, scope: string, value: string): void {
  editFrontendDraft(scope, persistence.staysInMemory(scope) ? "" : value);
  persistence.edit(scope, value);
}

export function restoreDraftIntoPersistence(
  persistence: DraftPersistence,
  tabId: string,
  draft: RestoredQueuedDraft,
): void {
  const textScope = `tab-session-chat:${tabId}`;
  const capsulesScope = `tab-session-chat-capsules:${tabId}`;
  const replyScope = `tab-session-chat-reply:${tabId}`;

  const existingText = readSavedScope(persistence, textScope);
  const existingCapsulesRaw = readSavedScope(persistence, capsulesScope);
  const existingRegistry = decodeCapsuleRegistry(existingCapsulesRaw);

  const merged = draft.fromSentContent
    ? absorbContentCapsules(draft.text, existingRegistry)
    : adoptRestoredCapsules(draft.text, draft.capsules, existingRegistry);
  let nextRegistry = merged.registry;
  let restoredText = merged.text;

  if (draft.attachments.length > 0) {
    const attached = capsulesForPaths(
      nextRegistry,
      draft.attachments.map((path) => ({
        path,
        ...(draft.voice.includes(path) ? { kind: "voice" as const } : {}),
      })),
      restoredText,
    );
    nextRegistry = attached.registry;
    restoredText = restoredText ? `${restoredText} ${attached.text}` : attached.text;
  }

  const existingReply = decodeComposerReply(readSavedScope(persistence, replyScope));
  const replyPlan = combineDisplacedReply(restoredText, draft.reply, existingReply);
  if (replyPlan.displacedQuoteMarker) {
    const absorbed = absorbContentCapsules(replyPlan.displacedQuoteMarker, nextRegistry);
    nextRegistry = absorbed.registry;
    restoredText = withReplyMarker(absorbed.text, replyPlan.text);
  } else {
    restoredText = replyPlan.text;
  }

  const encodedCapsules = encodeCapsuleRegistry(nextRegistry);
  if (encodedCapsules !== existingCapsulesRaw) {
    writeSavedScope(persistence, capsulesScope, encodedCapsules);
  }

  const combinedText = joinPrependedDraft(restoredText, existingText);
  if (combinedText !== existingText) {
    writeSavedScope(persistence, textScope, combinedText);
  }

  if (replyPlan.reply && !existingReply) {
    writeSavedScope(persistence, replyScope, encodeComposerReply(replyPlan.reply));
  }
}
