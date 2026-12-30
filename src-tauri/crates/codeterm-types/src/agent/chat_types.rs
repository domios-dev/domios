//! Rich-message types for the UI-mode chat tail pipeline.
//!
//! Distinct from `SessionMessage` (used by the session browser / restore
//! pipeline) — these carry the full polymorphic block structure each
//! provider's JSONL packs into one entry: text, thinking, tool_use,
//! tool_result. The chat UI renders each block kind on its own; codeterm
//! core doesn't interpret block payloads, it just shuttles them.
//!
//! Deliberately minimal: `role`, `ts`, and an array of opaque blocks.
//! Anything provider-specific (claude's `isMeta`, codex's reasoning
//! tags, custom display hints) goes INSIDE a block's `data` field, so
//! the wire contract doesn't grow per-provider knobs.

use serde::{Deserialize, Serialize};

/// A provider-agnostic interactive prompt surfaced to the chat UI. Populated
/// by the enrich pipeline (`AgentProvider::parse_interactive_events`), never
/// from raw JSONL parsing. New kinds (Confirm, Select, …) plug in here so call
/// sites that already render `Vec<InteractiveElement>` need no change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InteractiveElement {
    Question(InteractiveQuestion),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveQuestion {
    /// Stable widget key: `{tool_use_id}-{question_index}`.
    pub id: String,
    /// Source AskUserQuestion tool_use id — answer-routing correlation.
    pub tool_use_id: String,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub header: Option<String>,
    pub options: Vec<InteractiveOption>,
    pub multi_select: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveOption {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub value: Option<String>,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
pub struct MessageBlock {
    /// "text" | "thinking" | "tool_use" | "tool_result" | ...
    /// Plugin-defined string; the frontend renderer dispatches on it.
    pub kind: String,
    /// Block-specific payload. For "text"/"thinking" it's `{text: "..."}`.
    /// For "tool_use" it's `{id, name, input}`. For "tool_result" it's
    /// `{tool_use_id, content, is_error}`. Codeterm core treats this as
    /// opaque — plugins decide structure.
    #[serde(default)]
    pub data: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChatTimelineMarker {
    Queued,
    ExternalEdit {
        path: String,
    },
    ContextCompaction,
    /// Older rows of `session_id` exist before `before_offset` and load on demand.
    HistoryGap {
        source: ChatHistorySource,
        session_id: String,
        before_offset: u64,
        /// `BackendLog` only: the backend's opaque `historyPage` cursor; absent asks for the first page.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        cursor: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum ChatHistorySource {
    ProviderSession,
    ChatBackend,
    /// Rows a chatBackend pages from its own log through `historyPage`, older than the host log.
    BackendLog,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct ChatSessionIntent {
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub goal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub goal_status: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ts_rs::TS)]
pub struct RichMessage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_session_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "deserialize_known_vec"
    )]
    #[ts(
        as = "Option<Vec<super::background_work::BackgroundWorkObservation>>",
        optional
    )]
    pub background_work: Vec<super::background_work::BackgroundWorkObservation>,
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "deserialize_known_vec"
    )]
    #[ts(
        as = "Option<Vec<super::background_work::BackgroundToolCall>>",
        optional
    )]
    pub background_tool_calls: Vec<super::background_work::BackgroundToolCall>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_known_optional"
    )]
    #[ts(optional)]
    pub provider_observations: Option<codeterm_provider_signals::SessionObservations>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub context_usage: Option<super::context::TurnContext>,
    /// Free-form role string. Common values: "user", "assistant",
    /// "system". Plugin chooses; frontend renderer maps to styling.
    pub role: String,
    #[serde(default)]
    pub blocks: Vec<MessageBlock>,
    /// Unix seconds — null if the source row lacked a timestamp.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub ts: Option<i64>,
    /// Source row uuid — the stable id base for flattened `ChatMsg`s so the
    /// streaming UI merges in place instead of duplicating across polls.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub uuid: Option<String>,
    /// Claude `isMeta` rows (skill context, command meta) render as system
    /// messages rather than user turns.
    #[serde(
        rename = "isMeta",
        alias = "is_meta",
        skip_serializing_if = "Option::is_none",
        default
    )]
    #[ts(optional)]
    pub is_meta: Option<bool>,
    /// Provider source row classification preserved for normalization.
    #[serde(
        rename = "sourceType",
        alias = "source_type",
        skip_serializing_if = "Option::is_none",
        default
    )]
    #[ts(optional)]
    pub source_type: Option<String>,
    #[serde(
        rename = "sourceSubtype",
        alias = "source_subtype",
        skip_serializing_if = "Option::is_none",
        default
    )]
    #[ts(optional)]
    pub source_subtype: Option<String>,
    #[serde(
        rename = "timelineMarker",
        alias = "timeline_marker",
        skip_serializing_if = "Option::is_none",
        default,
        deserialize_with = "deserialize_known_optional"
    )]
    #[ts(optional)]
    pub timeline_marker: Option<ChatTimelineMarker>,
    #[serde(
        rename = "sessionIntent",
        alias = "session_intent",
        skip_serializing_if = "Option::is_none",
        default
    )]
    #[ts(optional)]
    pub session_intent: Option<ChatSessionIntent>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub level: Option<String>,
    #[serde(
        rename = "isCompactSummary",
        alias = "is_compact_summary",
        skip_serializing_if = "Option::is_none",
        default
    )]
    #[ts(optional)]
    pub is_compact_summary: Option<bool>,
    #[serde(
        rename = "isVisibleInTranscriptOnly",
        alias = "is_visible_in_transcript_only",
        skip_serializing_if = "Option::is_none",
        default
    )]
    #[ts(optional)]
    pub is_visible_in_transcript_only: Option<bool>,
    /// Raw ISO timestamp string passed straight through to the frontend.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub timestamp: Option<String>,
    /// Interactive prompts extracted from this message by the provider. Filled
    /// by the enrich pipeline, not by JSONL parsing.
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    #[ts(as = "Option<Vec<InteractiveElement>>", optional)]
    pub interactive: Vec<InteractiveElement>,
    /// Absolute start byte of the session record this row was parsed from.
    /// Host-assigned from the reader's byte range; never on the wire.
    #[serde(skip)]
    pub record_start: Option<u64>,
    /// Position among the uuid-less rows of the same record.
    #[serde(skip)]
    pub record_row: u32,
}

/// Keep recognized side-channel array entries from a JSON array so a newer
/// plugin emitting an unknown enum variant never drops sibling entries
/// or breaks the enclosing transcript row.
pub fn parse_known_vec<T>(items: Vec<serde_json::Value>) -> Result<Vec<T>, &'static str>
where
    T: serde::de::DeserializeOwned,
{
    let mut parsed = Vec::with_capacity(items.len());
    for item in items {
        if !item.is_object() {
            return Err("side-channel entry must be an object");
        }
        if let Ok(entry) = serde_json::from_value(item) {
            parsed.push(entry);
        }
    }
    Ok(parsed)
}

fn deserialize_known_vec<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    let Some(items) = Option::<Vec<serde_json::Value>>::deserialize(deserializer)? else {
        return Ok(Vec::new());
    };
    parse_known_vec(items).map_err(serde::de::Error::custom)
}

fn deserialize_display_subtype<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?
        .filter(|value| value != "host_general_bootstrap"))
}

fn deserialize_known_optional<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    let Some(value) = Option::<serde_json::Value>::deserialize(deserializer)? else {
        return Ok(None);
    };
    if !value.is_object() {
        return Err(serde::de::Error::custom(
            "optional metadata field must be an object or null",
        ));
    }
    Ok(serde_json::from_value(value).ok())
}

/// Result of a single delta read on a session JSONL. `new_offset` is the
/// byte offset to pass back on the next call to resume from. `messages`
/// is what was parsed from `[prev_offset .. new_offset)`. Empty
/// `messages` with `new_offset == prev_offset` means nothing new —
/// caller sleeps a bit and retries.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionDelta {
    pub new_offset: u64,
    pub messages: Vec<RichMessage>,
}

/// An image (or file) attachment on a user message, mirroring the frontend
/// `ChatAttachment`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachment {
    pub id: String,
    pub mime_type: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub path: Option<String>,
}

/// A single chat message shaped like the frontend `ChatMessage`
/// (`NormalizedChatMessage`), so the browser renders it with no extra
/// mapping. Produced by providers that parse a non-JSONL store in Rust
/// (e.g. opencode's sqlite) AND by the JSONL flatten path
/// (`rich_to_chat_msgs`) — the single normalized shape for all providers.
/// `id` must be stable across polls so the UI merges an updated message in
/// place instead of duplicating it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct ChatMsg {
    pub id: String,
    /// Native session id carried on archived rows whose `id` is scoped to an archive key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source_record: Option<super::delivery::SourceRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub runtime_source_item_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub inherited_from_session_id: Option<String>,
    /// Verified provider-owned message cursor for branching from this complete
    /// own-session assistant boundary; absent unless explicitly proven.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fork_cursor: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub segments: Option<Vec<codeterm_wire::envelope::MessageSegment>>,
    /// The envelope grammar that produced `segments`; a client built for
    /// another grammar refuses them instead of re-parsing `content`.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub segments_version: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub timestamp: Option<String>,
    /// Monotonic source-order ordinal (JSONL rich-message index / structured row
    /// position). The client's stable transcript-sort tiebreaker when timestamps
    /// are coarse (codex floors to seconds) or absent (cursor emits none).
    #[serde(default)]
    pub seq: i64,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    #[ts(type = "unknown")]
    #[ts(optional)]
    pub tool_edits: Option<serde_json::Value>,
    /// Human description supplied by the tool call source; never inferred.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_description: Option<String>,
    /// Short action title derived only from the call's own data.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_title: Option<String>,
    /// Flow identity the source proves; `tool_flow` rows open or close it.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_flow_id: Option<String>,
    /// Host-proven admission into an existing flow; absent on older rows.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub input_mid_turn: Option<bool>,
    /// Last row in that flow when this input was taken, when retained.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub input_after_id: Option<String>,
    /// Set when the action re-reports a command another call in its flow represents.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_echo: Option<bool>,
    /// Exact source row identity for a call/result link, when proven by the source.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_call_source_id: Option<String>,
    /// Result-link evidence state; unavailable evidence must not use positional pairing.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_pairing: Option<String>,
    /// Source-provided command outcome facts. Missing facts stay absent.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_exit_code: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_started_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_completed_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_interrupted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_background_task_id: Option<String>,
    /// Per-file diffs with the exact hunks the provider's own edit record supplied.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    #[ts(type = "unknown")]
    #[ts(optional)]
    pub file_diffs: Option<serde_json::Value>,
    /// Structured file/line locations reported by the tool call source.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    #[ts(type = "unknown")]
    pub tool_locations: Option<serde_json::Value>,
    /// Provider-neutral web or image result metadata (query, result count, local path), passed through verbatim.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    #[ts(type = "unknown")]
    #[ts(optional)]
    pub tool_rich_result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_name: Option<String>,
    /// Short, human-readable summary of the tool input (file path, command, …).
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_args: Option<String>,
    /// Raw tool input (provider-shaped) so the chat can render diffs/args.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    #[ts(type = "unknown")]
    #[ts(optional)]
    pub tool_input: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tool_error: Option<bool>,
    /// Images attached to a user message.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub attachments: Option<Vec<ChatAttachment>>,
    /// Standalone image payload (assistant image block).
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub image_data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub image_mime_type: Option<String>,
    /// System-message provenance (skill_context, <cmd>_meta, meta, …).
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    #[serde(deserialize_with = "deserialize_display_subtype")]
    pub system_subtype: Option<String>,
    #[serde(
        rename = "timelineMarker",
        alias = "timeline_marker",
        skip_serializing_if = "Option::is_none",
        default,
        deserialize_with = "deserialize_known_optional"
    )]
    #[ts(optional)]
    pub timeline_marker: Option<ChatTimelineMarker>,
    #[serde(
        rename = "sessionIntent",
        alias = "session_intent",
        skip_serializing_if = "Option::is_none",
        default
    )]
    #[ts(optional)]
    pub session_intent: Option<ChatSessionIntent>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub from_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub from_tab: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub from_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub from_purpose: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub from_context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub from_mesh: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub from_plugin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub plugin_icon_svg: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub inbound_kind: Option<String>,
    /// XML tag name for local-command entries.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub tag_name: Option<String>,
    /// Default-collapsed in the UI (tool calls/results, thinking).
    #[serde(skip_serializing_if = "std::ops::Not::not", default)]
    #[ts(as = "Option<bool>", optional)]
    pub collapsed: bool,
    /// Interactive prompts attached to this message (matched by tool_use id).
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    #[ts(as = "Option<Vec<InteractiveElement>>", optional)]
    pub interactive: Vec<InteractiveElement>,
}

impl ChatMsg {
    pub fn refresh_segments(&mut self) {
        let wire = std::mem::take(&mut self.content);
        self.refresh_segments_from(&wire);
        self.content = wire;
    }

    /// For a row whose stored `content` is already the clean body while the
    /// display segments come from the wire text that carried it.
    pub fn refresh_segments_from(&mut self, wire: &str) {
        let parsed = (self.kind == "user").then(|| codeterm_wire::envelope::parse_envelope(wire));
        self.segments_version = parsed
            .is_some()
            .then_some(codeterm_wire::envelope::ENVELOPE_GRAMMAR_VERSION);
        self.segments = parsed;
    }

    fn preserves_literal_owner_segments(&self) -> bool {
        if self.kind != "user"
            || self.segments_version != Some(codeterm_wire::envelope::ENVELOPE_GRAMMAR_VERSION)
        {
            return false;
        }
        let Some(segments) = self.segments.as_deref() else {
            return false;
        };
        let has_frame = segments.iter().any(|segment| {
            matches!(
                segment,
                codeterm_wire::envelope::MessageSegment::Frame { .. }
                    | codeterm_wire::envelope::MessageSegment::UnknownFrame { .. }
                    | codeterm_wire::envelope::MessageSegment::PartialFrame { .. }
            )
        });
        !has_frame
            && segments == codeterm_wire::envelope::parse_envelope_without_frames(&self.content)
    }

    pub fn with_segments(mut self) -> Self {
        // Host source evidence cannot be reconstructed from a claimed frame in display content,
        // and literal owner text must never be reparsed into an agent frame across cache/restore.
        if self.inbound_kind.is_none() && !self.preserves_literal_owner_segments() {
            self.refresh_segments();
        }
        self
    }
}

/// A host-originated ledger row: the exact wire text it delivered and the
/// server-parsed segments the UI renders instead of re-parsing that text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
pub struct SystemSend {
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub runtime_source_item_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub placement: Option<InputPlacement>,
    pub content: String,
    pub sent_at_ms: u64,
    #[serde(default)]
    pub segments: Vec<codeterm_wire::envelope::MessageSegment>,
    #[serde(default)]
    pub segments_version: u32,
}

impl SystemSend {
    pub fn new(content: &str, sent_at_ms: u64) -> Self {
        Self {
            runtime_source_item_id: None,
            placement: None,
            content: content.to_string(),
            sent_at_ms,
            segments: codeterm_wire::envelope::parse_envelope(content),
            segments_version: codeterm_wire::envelope::ENVELOPE_GRAMMAR_VERSION,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct InputPlacement {
    pub source_session_id: String,
    pub tool_flow_id: String,
    pub input_mid_turn: bool,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[ts(optional)]
    pub input_after_id: Option<String>,
}

#[cfg(test)]
mod tests;

/// Result of one structured-chat read. `cursor` is an opaque bookmark
/// (opencode: max part `time_created`) to pass back next poll. Empty
/// `messages` means nothing new.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StructuredChat {
    #[serde(default)]
    pub observations: Vec<RichMessage>,
    pub messages: Vec<ChatMsg>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub done: Option<bool>,
}
