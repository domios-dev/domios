//! Per-SSE-stream chat transcript interest filtering (`tab-chat-msg-*`).
//!
//! A web page declares which chat tabs it is actively listening to via
//! `?chat_tabs=a,b` on stream open, inline on `POST /api/tabs/{id}/chat-raw/start`
//! (applied before snapshot read so tab switches need no extra round trip), and
//! via `PUT /api/events/stream/{stream_id}/chat-tabs` for non-chat-start listeners
//! or when leaving a chat. Older clients that never declare `chat_tabs` receive
//! every `tab-chat-msg-*` event unchanged.

use crate::auth::CallerIdentity;
use crate::events::SystemEvent;
use axum::{extract::Path, http::StatusCode, Extension, Json};
use parking_lot::RwLock;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};

const CHAT_MSG_PREFIX: &str = "tab-chat-msg-";
pub(crate) const MAX_INTEREST_TABS: usize = 512;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ChatInterestOwner {
    Local,
    Relayed,
    Peer(String),
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum UpdateError {
    UnknownStream,
    Forbidden,
}

struct StreamEntry {
    owner: ChatInterestOwner,
    version: u64,
    selected: Option<HashSet<String>>,
}

#[derive(Default)]
pub(crate) struct ChatInterestRegistry {
    entries: RwLock<HashMap<String, StreamEntry>>,
}

static GLOBAL: LazyLock<Arc<ChatInterestRegistry>> =
    LazyLock::new(|| Arc::new(ChatInterestRegistry::default()));

pub(crate) fn global() -> &'static Arc<ChatInterestRegistry> {
    &GLOBAL
}

pub(crate) fn owner_for_caller(caller: Option<&CallerIdentity>) -> Option<ChatInterestOwner> {
    match caller {
        None | Some(CallerIdentity::Local) => Some(ChatInterestOwner::Local),
        Some(CallerIdentity::Relayed) => Some(ChatInterestOwner::Relayed),
        Some(CallerIdentity::Peer { instance_id, .. }) => {
            Some(ChatInterestOwner::Peer(instance_id.clone()))
        }
        Some(CallerIdentity::Tab(_)) | Some(CallerIdentity::ServicePush { .. }) => None,
    }
}

fn normalize_tab_ids<S: AsRef<str>>(ids: impl IntoIterator<Item = S>) -> HashSet<String> {
    let mut selected = HashSet::new();
    for raw in ids {
        let id = raw.as_ref().trim();
        if id.is_empty() {
            continue;
        }
        selected.insert(id.to_string());
        if selected.len() >= MAX_INTEREST_TABS {
            break;
        }
    }
    selected
}

/// `None` means the caller did not declare `chat_tabs` (older client: deliver all).
/// `Some("")` means an explicitly empty set (deliver no `tab-chat-msg-*` until updated).
pub(crate) fn parse_chat_tabs_query(raw: Option<&str>) -> Option<HashSet<String>> {
    raw.map(|value| normalize_tab_ids(value.split(',')))
}

pub(crate) fn chat_event_tab_id(event: &SystemEvent) -> Option<&str> {
    match event {
        SystemEvent::Generic { event_type, .. } => event_type.strip_prefix(CHAT_MSG_PREFIX),
        _ => None,
    }
}

impl ChatInterestRegistry {
    pub(crate) fn register(
        self: &Arc<Self>,
        stream_id: String,
        owner: ChatInterestOwner,
        initial: Option<HashSet<String>>,
    ) -> ChatInterestGuard {
        self.entries.write().insert(
            stream_id.clone(),
            StreamEntry {
                owner,
                version: 0,
                selected: initial,
            },
        );
        ChatInterestGuard {
            registry: Arc::clone(self),
            stream_id,
        }
    }

    /// Returns `Ok(true)` if the new version was applied, or `Ok(false)` when an
    /// older or duplicate version was ignored.
    pub(crate) fn update<S: AsRef<str>>(
        &self,
        stream_id: &str,
        owner: &ChatInterestOwner,
        version: u64,
        tab_ids: impl IntoIterator<Item = S>,
    ) -> Result<bool, UpdateError> {
        let mut entries = self.entries.write();
        let Some(entry) = entries.get_mut(stream_id) else {
            return Err(UpdateError::UnknownStream);
        };
        if &entry.owner != owner {
            return Err(UpdateError::Forbidden);
        }
        if version == 0 || version <= entry.version {
            return Ok(false);
        }
        entry.version = version;
        entry.selected = Some(normalize_tab_ids(tab_ids));
        Ok(true)
    }

    pub(crate) fn allows_tab(&self, stream_id: &str, tab_id: &str) -> bool {
        let entries = self.entries.read();
        let Some(entry) = entries.get(stream_id) else {
            return true;
        };
        match &entry.selected {
            None => true,
            Some(selected) => selected.contains(tab_id),
        }
    }
}

pub(crate) struct ChatInterestGuard {
    registry: Arc<ChatInterestRegistry>,
    stream_id: String,
}

impl ChatInterestGuard {
    pub(crate) fn stream_id(&self) -> &str {
        &self.stream_id
    }

    pub(crate) fn allows(&self, event: &SystemEvent) -> bool {
        let Some(tab_id) = chat_event_tab_id(event) else {
            return true;
        };
        self.registry.allows_tab(&self.stream_id, tab_id)
    }
}

impl Drop for ChatInterestGuard {
    fn drop(&mut self) {
        self.registry.entries.write().remove(&self.stream_id);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatInterestUpdateBody {
    pub tab_ids: Vec<String>,
    pub version: u64,
}

/// Apply inline chat-interest carried by `chat_raw_start` before reading the snapshot.
/// Unknown streams (e.g. disconnected before the request arrived) are ignored so
/// `chat_start` never fails because an event stream rotated.
pub(super) fn apply_from_chat_start(
    caller: Option<&CallerIdentity>,
    stream_id: Option<&str>,
    tab_ids: Option<Vec<String>>,
    version: Option<u64>,
) {
    let (Some(stream_id), Some(tab_ids), Some(version)) = (stream_id, tab_ids, version) else {
        return;
    };
    let Some(owner) = owner_for_caller(caller) else {
        return;
    };
    let _ = global().update(stream_id, &owner, version, tab_ids);
}

pub async fn update_stream_chat_tabs(
    Path(stream_id): Path<String>,
    caller: Option<Extension<CallerIdentity>>,
    Json(body): Json<ChatInterestUpdateBody>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let caller = caller.map(|extension| extension.0);
    let Some(owner) = owner_for_caller(caller.as_ref()) else {
        return Err((
            StatusCode::FORBIDDEN,
            "Chat interest requires an event stream caller".into(),
        ));
    };
    match global().update(&stream_id, &owner, body.version, body.tab_ids) {
        Ok(applied) => Ok(Json(json!({ "ok": true, "applied": applied }))),
        Err(UpdateError::UnknownStream) => Err((StatusCode::GONE, "Event stream closed".into())),
        Err(UpdateError::Forbidden) => Err((
            StatusCode::FORBIDDEN,
            "Event stream belongs to another caller".into(),
        )),
    }
}

#[cfg(test)]
#[path = "chat_interest/tests.rs"]
mod tests;
