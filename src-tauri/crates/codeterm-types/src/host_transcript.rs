use crate::{agent::chat_types::ChatMsg, api_contracts::ChatRowAppend};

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
}
