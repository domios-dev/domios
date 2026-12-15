//! Per-SSE-stream chat transcript interest filtering (`tab-chat-msg-*`).
//!
//! Invariant: any failure, lateness, or doubt may only cost extra traffic, never
//! dropped chat text. Adding a chat rides inline on `POST /api/tabs/{id}/chat-raw/start`
//! before the snapshot is read (for every `follow_tail` value); leaving a chat is
//! a best-effort `DELETE /api/events/stream/{stream_id}/chat-tabs/{tab_id}?generation=N`
//! gated by per-chat monotonic generation so a late leave can never turn off a
//! chat that has been opened again.

use crate::auth::CallerIdentity;
use crate::events::SystemEvent;
use axum::{
    extract::{Path, Query},
    http::StatusCode,
    Extension, Json,
};
use parking_lot::RwLock;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};

const CHAT_MSG_PREFIX: &str = "tab-chat-msg-";
pub(crate) const MAX_INTEREST_TABS: usize = 512;
const MAX_VERSION_ENTRIES: usize = MAX_INTEREST_TABS * 4;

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

enum FilterState {
    All,
    Selected {
        active: HashSet<String>,
        versions: HashMap<String, u64>,
    },
}

struct StreamEntry {
    owner: ChatInterestOwner,
    filter: FilterState,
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

/// Returns `None` if the set exceeds `MAX_INTEREST_TABS` so callers fall back
/// to unfiltered delivery rather than silently dropping a chat.
fn normalize_tab_ids<S: AsRef<str>>(ids: impl IntoIterator<Item = S>) -> Option<HashSet<String>> {
    let mut selected = HashSet::new();
    for raw in ids {
        let id = raw.as_ref().trim();
        if id.is_empty() {
            continue;
        }
        selected.insert(id.to_string());
        if selected.len() > MAX_INTEREST_TABS {
            return None;
        }
    }
    Some(selected)
}

/// `None` means unfiltered (`FilterState::All`: older client, other module, or over cap).
/// `Some("")` means an explicitly empty set (`FilterState::Selected` with no active chats).
pub(crate) fn parse_chat_tabs_query(raw: Option<&str>) -> Option<HashSet<String>> {
    raw.and_then(|value| normalize_tab_ids(value.split(',')))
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
        let filter = match initial {
            Some(active) if active.len() <= MAX_INTEREST_TABS => FilterState::Selected {
                active,
                versions: HashMap::new(),
            },
            _ => FilterState::All,
        };
        self.entries
            .write()
            .insert(stream_id.clone(), StreamEntry { owner, filter });
        ChatInterestGuard {
            registry: Arc::clone(self),
            stream_id,
        }
    }

    /// Add `tab_id` to the stream before reading its snapshot.
    /// When the stream was previously unfiltered (`All`), transitions to `Selected`
    /// seeded with `tab_id` plus any `seed_tabs` already open on the page.
    pub(crate) fn add_tab<S: AsRef<str>>(
        &self,
        stream_id: &str,
        owner: &ChatInterestOwner,
        tab_id: &str,
        generation: u64,
        seed_tabs: Option<Vec<S>>,
    ) -> Result<bool, UpdateError> {
        let tab_id = tab_id.trim();
        if tab_id.is_empty() {
            return Ok(false);
        }
        let mut entries = self.entries.write();
        let Some(entry) = entries.get_mut(stream_id) else {
            return Err(UpdateError::UnknownStream);
        };
        if &entry.owner != owner {
            return Err(UpdateError::Forbidden);
        }
        match &mut entry.filter {
            FilterState::All => {
                let mut active = match seed_tabs {
                    Some(tabs) => match normalize_tab_ids(tabs) {
                        Some(set) => set,
                        None => return Ok(true),
                    },
                    None => HashSet::new(),
                };
                active.insert(tab_id.to_string());
                if active.len() > MAX_INTEREST_TABS {
                    return Ok(true);
                }
                let mut versions = HashMap::new();
                versions.insert(tab_id.to_string(), generation);
                entry.filter = FilterState::Selected { active, versions };
                Ok(true)
            }
            FilterState::Selected { active, versions } => {
                let current = versions.get(tab_id).copied().unwrap_or(0);
                if generation < current {
                    return Ok(false);
                }
                versions.insert(tab_id.to_string(), generation);
                active.insert(tab_id.to_string());
                if active.len() > MAX_INTEREST_TABS || versions.len() > MAX_VERSION_ENTRIES {
                    entry.filter = FilterState::All;
                }
                Ok(true)
            }
        }
    }

    /// Best-effort removal of `tab_id` for the start `generation` it belongs to.
    /// Older generations (`generation < current`) are ignored so a late leave
    /// can never turn off a chat that was opened again.
    pub(crate) fn leave_tab(
        &self,
        stream_id: &str,
        owner: &ChatInterestOwner,
        tab_id: &str,
        generation: u64,
    ) -> Result<bool, UpdateError> {
        let tab_id = tab_id.trim();
        if tab_id.is_empty() {
            return Ok(false);
        }
        let mut entries = self.entries.write();
        let Some(entry) = entries.get_mut(stream_id) else {
            return Err(UpdateError::UnknownStream);
        };
        if &entry.owner != owner {
            return Err(UpdateError::Forbidden);
        }
        let FilterState::Selected { active, versions } = &mut entry.filter else {
            return Ok(false);
        };
        let current = versions.get(tab_id).copied().unwrap_or(0);
        if generation < current {
            return Ok(false);
        }
        versions.insert(tab_id.to_string(), generation);
        active.remove(tab_id);
        if versions.len() > MAX_VERSION_ENTRIES {
            entry.filter = FilterState::All;
        }
        Ok(true)
    }

    pub(crate) fn allows_tab(&self, stream_id: &str, tab_id: &str) -> bool {
        let entries = self.entries.read();
        let Some(entry) = entries.get(stream_id) else {
            return true;
        };
        match &entry.filter {
            FilterState::All => true,
            FilterState::Selected { active, .. } => active.contains(tab_id),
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
pub struct LeaveChatTabQuery {
    #[serde(default)]
    pub generation: u64,
}

/// Apply inline chat-interest carried by `chat_raw_start` before reading the snapshot.
/// Unknown streams (e.g. rotated before the request arrived) are ignored so
/// `chat_start` never fails because an event stream closed.
pub(super) fn apply_from_chat_start(
    caller: Option<&CallerIdentity>,
    stream_id: Option<&str>,
    tab_id: &str,
    generation: Option<u64>,
    seed_tabs: Option<Vec<String>>,
) {
    let Some(stream_id) = stream_id else {
        return;
    };
    let Some(owner) = owner_for_caller(caller) else {
        return;
    };
    let _ = global().add_tab(
        stream_id,
        &owner,
        tab_id,
        generation.unwrap_or(0),
        seed_tabs,
    );
}

pub async fn leave_stream_chat_tab(
    Path((stream_id, tab_id)): Path<(String, String)>,
    Query(query): Query<LeaveChatTabQuery>,
    caller: Option<Extension<CallerIdentity>>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let caller = caller.map(|extension| extension.0);
    let Some(owner) = owner_for_caller(caller.as_ref()) else {
        return Err((
            StatusCode::FORBIDDEN,
            "Chat interest requires an event stream caller".into(),
        ));
    };
    match global().leave_tab(&stream_id, &owner, &tab_id, query.generation) {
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
