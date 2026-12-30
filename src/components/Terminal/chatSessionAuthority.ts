import {
  parseItemCountingCursor,
  type LiveRowAppend,
  type NormalizedChatMessage as ChatMessage,
  type TranscriptState,
} from "@codeterm/chat-core";
import { isByteResumeCursor } from "./chatResume";

export type TranscriptAuthority = Pick<import("../../../gen/ChatStartResult").ChatStartResult, "source_session_id" | "session_binding_nonce">;

export function transcriptAuthorityMatches(
  listener: TranscriptAuthority | null,
  sessionId: string | null,
  nonce: string | null | undefined,
): boolean {
  return listener != null && listener.source_session_id === sessionId
    && (listener.session_binding_nonce ?? null) === (nonce ?? null);
}

export function needsTranscriptAttachment(
  requested: TranscriptAuthority | null,
  sessionId: string | null,
  nonce: string | null | undefined,
  active: boolean,
  listenerReady: boolean,
): boolean {
  return active && listenerReady && !transcriptAuthorityMatches(requested, sessionId, nonce);
}

export type ChatAttachmentState =
  | "idle"
  | "attaching"
  | "awaiting_session"
  | "awaiting_store"
  | "attached"
  | "failed";

export function attachmentStateForSnapshot(
  snapshot: Pick<ChatStartResult, "pending">,
): ChatAttachmentState {
  return snapshot.pending === true ? "awaiting_store" : "attached";
}

export function attachmentActivity(
  state: ChatAttachmentState,
  loading: boolean,
  hadBoundSession: boolean,
  hasBoundSession = hadBoundSession,
): { loading: boolean; recovering: boolean } {
  return {
    loading: state !== "attached" && loading,
    recovering: hadBoundSession && (state === "awaiting_store" || (state === "awaiting_session" && hasBoundSession)),
  };
}

/** Why the host cannot show a transcript for a session it is bound to. Both are
 *  reported states, not waits: an observed delta is what clears either. */
export type ChatUnavailableReason = "no_transcript_source" | "authority_mismatch" | import("@codeterm/chat-core").HostTranscriptSourceUnavailable;

export type ChatStartResult = Omit<import("../../../gen/ChatStartResult").ChatStartResult, "messages" | "archived_messages" | "kind" | "offset_kind" | "start_offset" | "pending" | "source_missing"> & Partial<Pick<import("../../../gen/ChatStartResult").ChatStartResult, "kind" | "offset_kind" | "start_offset" | "pending" | "source_missing">> & {messages?: ChatMessage[]; archived_messages?: ChatMessage[]};

export type KnownChatWindow = import("../../../gen/KnownChatWindow").KnownChatWindow;

export function chatStartBatchKind(kind: ChatStartResult["kind"]): "snapshot" | "delta" | null {
  return kind === "unchanged" ? null : kind === "delta" ? "delta" : "snapshot";
}

export function knownWindowForAuthority(
  known: KnownChatWindow | undefined,
  sessionId: string | null,
  nonce: string | null | undefined,
): KnownChatWindow | undefined {
  return known && transcriptAuthorityMatches(known, sessionId, nonce) ? known : undefined;
}

export function hasHeldSnapshotBinding(
  snapshotBinding: string | undefined,
  windowKey: string,
  sessionBindingNonce: string | null | undefined,
): boolean {
  return snapshotBinding === `${windowKey}|${sessionBindingNonce ?? ""}`;
}

export function rememberedKnownWindow(
  payload: Pick<ChatMsgEvent, "cursor" | "offset" | "source_session_id" | "session_binding_nonce"> & { file_length?: number },
  previousWindow: KnownChatWindow | undefined,
  kind: "bytes" | "items",
): KnownChatWindow | null {
  if (payload.cursor == null || payload.offset == null || payload.source_session_id == null) return null;
  if (kind === "bytes") {
    const previousLength = previousWindow
      && transcriptAuthorityMatches(previousWindow, payload.source_session_id, payload.session_binding_nonce)
      ? previousWindow.file_length
      : 0;
    return {
      source_session_id: payload.source_session_id,
      session_binding_nonce: payload.session_binding_nonce,
      end_offset: payload.offset,
      file_length: Math.max(payload.file_length ?? previousLength, payload.offset),
      cursor: payload.cursor,
    };
  }
  if (payload.file_length == null) return null;
  return {
    source_session_id: payload.source_session_id,
    session_binding_nonce: payload.session_binding_nonce,
    end_offset: payload.offset,
    file_length: payload.file_length,
    cursor: payload.cursor,
  };
}

export function transcriptHoldsKnownTail(
  state: TranscriptState,
  known: KnownChatWindow,
): boolean {
  if (state.detachedUnit != null) return false;
  let unit: "bytes" | "items";
  if (isByteResumeCursor(known.cursor)) {
    unit = "bytes";
  } else {
    const itemCursor = parseItemCountingCursor(known.cursor);
    if (itemCursor == null || state.itemEpoch !== itemCursor.epoch) return false;
    unit = "items";
  }
  if (state.lastKnownEnd != null && state.lastKnownEnd.unit === unit && state.lastKnownEnd.end > known.end_offset) {
    return false;
  }
  let newestEnd = -1;
  let hasExactNonShedEnd = false;
  let hasShedAtOrPastEnd = false;
  for (const segment of state.segments) {
    if (segment.range == null) continue;
    const segUnit = segment.range.unit === "items" ? "items" : "bytes";
    if (segUnit !== unit) continue;
    if (segment.range.end > newestEnd) newestEnd = segment.range.end;
    if (segment.shed) {
      if (segment.range.end >= known.end_offset) hasShedAtOrPastEnd = true;
      continue;
    }
    if (segment.range.end === known.end_offset) hasExactNonShedEnd = true;
  }
  return hasExactNonShedEnd && !hasShedAtOrPastEnd && newestEnd === known.end_offset;
}

export type ChatBackfillResult = Omit<import("../../../gen/ChatBackfillResult").ChatBackfillResult, "messages" | "offset_kind"> & Partial<Pick<import("../../../gen/ChatBackfillResult").ChatBackfillResult, "offset_kind">> & {messages?: ChatMessage[]};

export type ChatMsgEvent = Omit<import("../../../gen/ChatMsgEvent").ChatMsgEvent, "messages" | "cursor" | "appends"> & Partial<Pick<import("../../../gen/ChatMsgEvent").ChatMsgEvent, "cursor">> & { messages: ChatMessage[]; appends?: readonly LiveRowAppend[] } & Partial<Pick<import("../../../gen/ChatStartResult").ChatStartResult, "offset_kind">>;

export function hasMaterializedArchivedRows(rows: readonly ChatMessage[] | undefined): boolean {
  return Boolean(rows?.some((row) => row.timelineMarker?.kind !== "history_gap"));
}

export function canAdoptTranscriptAuthority(
  incoming: TranscriptAuthority,
  tabSessionId: string | null,
  tabSessionBindingNonce: string | null,
  allowUnboundAuthority = false,
): boolean {
  if (tabSessionId == null && !allowUnboundAuthority) return false;
  return transcriptAuthorityMatches(incoming, tabSessionId, tabSessionBindingNonce);
}
