import type { HostTranscriptSourceUnavailable, LiveRowAppend, NormalizedChatMessage as ChatMessage } from "@codeterm/chat-core";

export type ChatAttachmentState =
  | "idle"
  | "attaching"
  | "awaiting_session"
  | "awaiting_store"
  | "attached"
  | "failed";

/** Why the host cannot show a transcript for a session it is bound to. */
export type ChatUnavailableReason = "no_transcript_source" | "authority_mismatch" | HostTranscriptSourceUnavailable;

export type ChatStartResult = Omit<import("../../../gen/ChatStartResult").ChatStartResult, "messages" | "archived_messages" | "kind" | "offset_kind" | "start_offset" | "pending" | "source_missing"> & Partial<Pick<import("../../../gen/ChatStartResult").ChatStartResult, "kind" | "offset_kind" | "start_offset" | "pending" | "source_missing">> & {messages?: ChatMessage[]; archived_messages?: ChatMessage[]};

export type ChatBackfillResult = Omit<import("../../../gen/ChatBackfillResult").ChatBackfillResult, "messages" | "offset_kind"> & Partial<Pick<import("../../../gen/ChatBackfillResult").ChatBackfillResult, "offset_kind">> & {messages?: ChatMessage[]};

export type ChatMsgEvent = Omit<import("../../../gen/ChatMsgEvent").ChatMsgEvent, "messages" | "cursor" | "appends"> & Partial<Pick<import("../../../gen/ChatMsgEvent").ChatMsgEvent, "cursor">> & { messages: ChatMessage[]; appends?: readonly LiveRowAppend[] } & Partial<Pick<import("../../../gen/ChatStartResult").ChatStartResult, "offset_kind">>;
