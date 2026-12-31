use crate::{agent::chat_types::ChatMsg, api_contracts::ChatRowAppend};

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize, ts_rs::TS)]
pub struct HostTranscriptCut {
    pub epoch: String,
    pub revision: u64,
}

#[derive(Clone, Debug, serde::Deserialize, serde::Serialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HostTranscriptTarget {
    Before { id: String },
    After { id: String },
    Around { id: String },
}

#[derive(Clone, Copy, Debug, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum HostTranscriptUnavailable {
    EpochChanged,
    NotFound,
    HistoryUnavailable,
}

#[derive(Clone, Copy, Debug, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum HostTranscriptSourceUnavailable {
    NoSource,
    Missing,
    Unreadable,
    ProviderRemoved,
}

#[derive(Clone, Debug, serde::Serialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HostTranscriptPageResult {
    Page {
        page: HostTranscriptPage,
    },
    Unavailable {
        reason: HostTranscriptUnavailable,
    },
    #[serde(rename = "unavailable")]
    SourceUnavailable {
        reason: HostTranscriptSourceUnavailable,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        detail: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum HostTranscriptOlder {
    Available,
    Complete,
    Lost,
}

#[derive(Clone, Debug, serde::Serialize, ts_rs::TS)]
pub struct HostTranscriptPage {
    pub epoch: String,
    pub revision: u64,
    pub rows: Vec<ChatMsg>,
    pub start: u64,
    pub end: u64,
    pub older: HostTranscriptOlder,
}

#[derive(Clone, Debug, serde::Serialize, ts_rs::TS)]
pub struct HostTranscriptChange {
    pub epoch: String,
    pub revision: u64,
    pub upserts: Vec<ChatMsg>,
    pub removals: Vec<String>,
    pub appends: Vec<ChatRowAppend>,
}

#[derive(Clone, Debug, serde::Serialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HostTranscriptRead {
    Page {
        page: HostTranscriptPage,
    },
    Changes {
        epoch: String,
        revision: u64,
        changes: Vec<HostTranscriptChange>,
    },
    Unavailable {
        reason: HostTranscriptSourceUnavailable,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        detail: Option<String>,
    },
}
