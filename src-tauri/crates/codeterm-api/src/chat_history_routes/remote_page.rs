use codeterm_service_core::{
    agent::chat_types::{ChatHistorySource, ChatMsg, ChatTimelineMarker},
    service::{tab_chat::history_gap, ServiceContext},
};
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    collections::{BTreeMap, VecDeque},
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    sync::Arc,
};

pub(crate) const CURSOR: &str = "remote_snapshot";
const WIRE_BYTES: usize = 256 * 1024;
const GAP_RESERVE: usize = 1024;
const MAX_STAGED_BYTES: u64 = 256 * 1024 * 1024;
const MAX_STAGED_SNAPSHOTS: usize = 16;

#[derive(PartialEq, Eq)]
pub(crate) struct Binding {
    tab: String,
    session: Option<String>,
    nonce: Option<String>,
}

impl Binding {
    pub(crate) fn read(svc: &ServiceContext, tab_id: &str) -> Result<Self, String> {
        let mux = svc.mux.read();
        let tab = mux.get_tab(tab_id).ok_or("Tab not found")?;
        Ok(Self {
            tab: tab.id.clone(),
            session: tab.agent_session_id.clone(),
            nonce: tab.session_binding_nonce.clone(),
        })
    }
}

struct Staged {
    id: String,
    binding: Binding,
    pages: BTreeMap<u64, (u64, usize)>,
    file: Mutex<File>,
    bytes: u64,
}

#[derive(Default)]
struct Continuations(Mutex<VecDeque<Arc<Staged>>>);

impl Continuations {
    fn insert(&self, stage: Staged) {
        let mut stages = self.0.lock();
        let mut total = stages.iter().map(|stage| stage.bytes).sum::<u64>() + stage.bytes;
        while total > MAX_STAGED_BYTES || stages.len() >= MAX_STAGED_SNAPSHOTS {
            let Some(evicted) = stages.pop_front() else {
                break;
            };
            total -= evicted.bytes;
        }
        stages.push_back(Arc::new(stage));
    }
}

#[derive(Serialize)]
pub(super) struct HistoryPage {
    pub(super) messages: Vec<ChatMsg>,
}

fn encode(payload: &impl Serialize) -> Result<Vec<u8>, String> {
    let bytes = serde_json::to_vec(payload).map_err(|error| error.to_string())?;
    if bytes.len() > WIRE_BYTES {
        return Err("Chat page exceeds its response budget".into());
    }
    Ok(bytes)
}

struct RowBudget(usize);

impl Write for RowBudget {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(data.len())
            .ok_or(std::io::ErrorKind::WriteZero)?;
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn row_size(row: &ChatMsg, budget: usize) -> Option<usize> {
    let mut remaining = RowBudget(budget);
    serde_json::to_writer(&mut remaining, row).ok()?;
    Some(budget - remaining.0)
}

fn oversized_row(row: ChatMsg) -> ChatMsg {
    let mut content = match row.kind.as_str() {
        "user" | "assistant" => row.content.chars().take(4096).collect::<String>(),
        _ => String::new(),
    };
    if !content.is_empty() {
        content.push_str("\n\n");
    }
    content.push_str("[This history item exceeds the remote display budget.]");
    ChatMsg {
        id: row.id,
        kind: match row.kind.as_str() {
            "user" | "assistant" => row.kind,
            _ => "system".into(),
        },
        content,
        seq: row.seq,
        timestamp: row.timestamp,
        inbound_kind: row.inbound_kind,
        from_context: row.from_context,
        ..Default::default()
    }
}

fn gap(id: &str, before: u64) -> ChatMsg {
    let mut gap = history_gap::marker(ChatHistorySource::ProviderSession, id, before);
    if let Some(ChatTimelineMarker::HistoryGap { cursor, .. }) = &mut gap.timeline_marker {
        *cursor = Some(CURSOR.into());
    }
    gap
}

fn take_tail(rows: &mut Vec<ChatMsg>, mut budget: usize) -> Result<Vec<ChatMsg>, String> {
    let row_limit = budget;
    let mut tail = Vec::new();
    while let Some(row) = rows.last() {
        let size = match row_size(row, row_limit.saturating_sub(1)) {
            Some(size) => size,
            None => {
                let row = rows.pop().ok_or("Chat row disappeared")?;
                let row = oversized_row(row);
                let size = row_size(&row, row_limit.saturating_sub(1))
                    .ok_or("Chat row metadata exceeds its response budget")?;
                rows.push(row);
                size
            }
        };
        let Some(remaining) = budget.checked_sub(size + 1) else {
            break;
        };
        budget = remaining;
        tail.extend(rows.pop());
    }
    tail.reverse();
    Ok(tail)
}

fn split(
    svc: &ServiceContext,
    binding: Binding,
    mut rows: Vec<ChatMsg>,
    envelope_bytes: usize,
) -> Result<Vec<ChatMsg>, String> {
    let budget = WIRE_BYTES
        .checked_sub(envelope_bytes + GAP_RESERVE)
        .ok_or("Chat page metadata exceeds its response budget")?;
    let mut tail = take_tail(&mut rows, budget)?;
    if rows.is_empty() {
        return Ok(tail);
    }

    let id = uuid::Uuid::new_v4().simple().to_string();
    tail.insert(0, gap(&id, rows.len() as u64));
    let mut file = tempfile::tempfile().map_err(|error| error.to_string())?;
    let mut pages = BTreeMap::new();
    let mut bytes = 0;
    while !rows.is_empty() {
        let before = rows.len() as u64;
        let mut messages = take_tail(&mut rows, WIRE_BYTES - GAP_RESERVE)?;
        if !rows.is_empty() {
            messages.insert(0, gap(&id, rows.len() as u64));
        }
        let page = encode(&HistoryPage { messages })?;
        if bytes + page.len() as u64 > MAX_STAGED_BYTES {
            return Err("Chat history exceeds the remote continuation budget".into());
        }
        file.write_all(&page).map_err(|error| error.to_string())?;
        pages.insert(before, (bytes, page.len()));
        bytes += page.len() as u64;
    }
    if binding != Binding::read(svc, &binding.tab)? {
        return Err("Chat binding changed while paging its history".into());
    }
    svc.ext_or_init(Continuations::default).insert(Staged {
        id,
        binding,
        pages,
        file: Mutex::new(file),
        bytes,
    });
    Ok(tail)
}

pub(crate) fn snapshot(
    svc: &ServiceContext,
    binding: Binding,
    mut result: codeterm_service_core::service::tab_chat::results::ChatStartResult,
) -> Result<Vec<u8>, String> {
    if let Some(rows) = result.messages.take() {
        result.messages = Some(Vec::new());
        let envelope = encode(&result)?.len();
        result.messages = Some(split(svc, binding, rows, envelope)?);
    }
    encode(&result)
}

pub(super) fn history(
    svc: &ServiceContext,
    binding: Binding,
    rows: Vec<ChatMsg>,
) -> Result<Vec<u8>, String> {
    let messages = split(
        svc,
        binding,
        rows,
        encode(&HistoryPage {
            messages: Vec::new(),
        })?
        .len(),
    )?;
    encode(&HistoryPage { messages })
}

pub(super) fn continuation(
    svc: &ServiceContext,
    tab: &str,
    id: &str,
    before: u64,
) -> Result<Vec<u8>, String> {
    let binding = Binding::read(svc, tab)?;
    let stage = svc
        .ext_or_init(Continuations::default)
        .0
        .lock()
        .iter()
        .find(|stage| stage.id == id && stage.binding == binding)
        .cloned()
        .ok_or("Earlier messages expired. Reopen this chat to load them again.")?;
    let &(offset, len) = stage
        .pages
        .get(&before)
        .ok_or("Unknown chat history position")?;
    let mut file = stage.file.lock();
    let mut bytes = vec![0; len];
    file.seek(SeekFrom::Start(offset))
        .and_then(|_| file.read_exact(&mut bytes))
        .map_err(|error| error.to_string())?;
    drop(file);
    if binding != Binding::read(svc, tab)? {
        return Err("Chat binding changed while reading its history".into());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests;
