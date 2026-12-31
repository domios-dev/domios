use crate::agent::chat_types::ChatMsg;
use serde::Serialize;

#[derive(serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum ChatOffsetKind {
    Bytes,
    Items,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum ChatStartKind {
    #[default]
    Snapshot,
    Unchanged,
    Delta,
}

#[derive(Clone, serde::Deserialize, ts_rs::TS)]
pub struct KnownChatWindow {
    pub source_session_id: String,
    pub session_binding_nonce: Option<String>,
    pub end_offset: u64,
    pub file_length: u64,
    pub cursor: String,
}

#[derive(serde::Serialize, ts_rs::TS)]
pub struct ChatStartResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub transcript: Option<crate::host_transcript::HostTranscriptRead>,
    pub kind: ChatStartKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub file_length: Option<u64>,
    /// Vestigial raw-text channel; chat_start returns parsed `messages` today.
    pub text: String,
    pub offset_kind: ChatOffsetKind,
    pub start_offset: u64,
    pub offset: u64,
    /// Agent provisioning is in flight; the tab boot state supplies its visible
    /// progress until the mux reports a session id.
    #[serde(default)]
    pub pending: bool,
    /// Structured providers (sqlite-backed, e.g. opencode) return parsed
    /// messages here instead of raw `text`; the frontend renders them directly
    /// and listens on `tab-chat-msg-{id}` for deltas. `None` = JSONL provider.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub messages: Option<Vec<crate::agent::chat_types::ChatMsg>>,
    /// Read-only rows from prior provider sessions, ordered before this session.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub archived_messages: Option<Vec<crate::agent::chat_types::ChatMsg>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cursor: Option<String>,
    pub source_session_id: Option<String>,
    pub session_binding_nonce: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub subscription_id: Option<String>,
    /// The provider named no transcript source for this bound session, so
    /// nothing is loading one: the chat view reports unavailable, never waits.
    pub source_missing: bool,
}

#[derive(serde::Serialize, ts_rs::TS)]
pub struct ChatBackfillResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub transcript: Option<crate::host_transcript::HostTranscriptRead>,
    pub text: String,
    pub offset_kind: ChatOffsetKind,
    pub start_offset: u64,
    pub end_offset: u64,
    /// Window parsed with the tab's own provider parser — same normalized
    /// shape as `ChatStartResult::messages`, ready to merge client-side.
    pub messages: Vec<crate::agent::chat_types::ChatMsg>,
    pub source_session_id: Option<String>,
    pub session_binding_nonce: Option<String>,
    /// This page reaches the oldest row still kept, and earlier ones are gone.
    pub older_lost: bool,
}

#[derive(serde::Serialize, ts_rs::TS)]
pub struct ResumeDelta {
    pub messages: Vec<ChatMsg>,
    pub start_offset: u64,
    pub offset: u64,
    pub cursor: String,
    pub source_session_id: String,
    pub session_binding_nonce: Option<String>,
}

#[derive(serde::Serialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChatResumeResult {
    HostTranscript {
        transcript: crate::host_transcript::HostTranscriptRead,
        pending: bool,
    },
    Resumed {
        deltas: Vec<ResumeDelta>,
        caught_up: bool,
    },
    ResetRequired {
        reason: ResumeResetReason,
    },
    Unsupported {
        source_kind: ResumeSourceKind,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum ResumeSourceKind {
    Bytes,
    Revision,
    Items,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum ResumeResetReason {
    EpochChanged,
    Compacted,
    InvalidCursor,
}

#[derive(serde::Serialize, ts_rs::TS)]
pub struct ChatMsgEvent<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub diagnostic_epoch: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub diagnostic_live: Option<&'a LiveRuntimeOrigin>,
    pub tab_id: &'a str,
    pub messages: &'a [ChatMsg],
    pub cursor: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub start_offset: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub offset: Option<u64>,
    pub source_session_id: Option<&'a str>,
    pub session_binding_nonce: Option<&'a str>,
    /// In-place growth of rows this stream already sent in full; a client applies one only
    /// when its stored field has exactly the stated base, otherwise it recovers the full row.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub appends: Option<&'a [ChatRowAppend]>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum ChatRowAppendField {
    Content,
    ToolResult,
}

/// `base_len` counts UTF-16 code units and `base_hash` is the shared live-row hash of the
/// field value the append extends; every other row field equals the previous emission.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
pub struct ChatRowAppend {
    pub id: String,
    pub seq: i64,
    pub field: ChatRowAppendField,
    pub base_len: u64,
    pub base_hash: String,
    pub append: String,
}

#[derive(serde::Serialize, ts_rs::TS)]
pub struct LiveRuntimeOrigin {
    pub kind: &'static str,
    pub turn: String,
}
