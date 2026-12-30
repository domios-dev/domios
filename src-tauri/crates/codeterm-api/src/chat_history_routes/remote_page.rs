use super::{read_history_rows, ChatHistoryBody};
use codeterm_service_core::{
    agent::chat_types::{ChatHistorySource, ChatMsg, ChatTimelineMarker},
    service::{
        agent_runtime::transport::transcript_page,
        tab_chat::{
            history_gap,
            results::{ChatOffsetKind, ChatStartResult},
            resume, session_window,
        },
        ServiceContext,
    },
};
use serde::{Deserialize, Serialize};
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    io::Write,
};

pub(super) const PREFIX: &str = "remote_snapshot:";
const WIRE_BYTES: usize = 256 * 1024;
const MAX_CURSOR_BYTES: usize = 8 * 1024;
const GAP_RESERVE: usize = 2 * MAX_CURSOR_BYTES + 1024;

#[derive(PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Binding {
    tab: String,
    session: Option<String>,
    nonce: Option<String>,
    scoped_visit: bool,
}

impl Binding {
    pub(crate) fn read(svc: &ServiceContext, tab_id: &str) -> Result<Self, String> {
        let mux = svc.mux.read();
        let tab = mux.get_tab(tab_id).ok_or("Tab not found")?;
        Ok(Self {
            tab: tab.id.clone(),
            session: tab.agent_session_id.clone(),
            nonce: tab.session_binding_nonce.clone(),
            scoped_visit: tab.context_epoch_archives.iter().any(|entry| {
                entry
                    .visit
                    .as_ref()
                    .is_some_and(|visit| visit.tab_id == tab.id)
                    && tab.agent_type.as_deref() == Some(entry.provider.as_str())
                    && tab.agent_session_id.as_deref() == Some(entry.session_id.as_str())
            }),
        })
    }
}

#[derive(Serialize, Deserialize)]
struct Cursor {
    binding: Binding,
    replay: Replay,
    cut: Cut,
}

#[derive(Serialize, Deserialize)]
enum Replay {
    Snapshot {
        cursor: String,
        start: u64,
        end: u64,
        items: bool,
    },
    History(ChatHistoryBody),
}

#[derive(Serialize, Deserialize)]
enum Cut {
    ThroughRow(String),
    Prefix { count: usize, fingerprint: u64 },
}

#[derive(Serialize)]
pub(super) struct HistoryPage {
    pub(super) messages: Vec<ChatMsg>,
}

pub(super) fn is_continuation(cursor: Option<&str>) -> bool {
    cursor.is_some_and(|cursor| cursor.starts_with(PREFIX))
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

fn oversized_row(row: &ChatMsg) -> ChatMsg {
    let mut content = match row.kind.as_str() {
        "user" | "assistant" => row.content.chars().take(4096).collect::<String>(),
        _ => String::new(),
    };
    if !content.is_empty() {
        content.push_str("\n\n");
    }
    content.push_str("[This history item exceeds the remote display budget.]");
    ChatMsg {
        id: row.id.clone(),
        source_session_id: row.source_session_id.clone(),
        kind: match row.kind.as_str() {
            "user" | "assistant" => row.kind.clone(),
            _ => "system".into(),
        },
        content,
        seq: row.seq,
        timestamp: row.timestamp.clone(),
        inbound_kind: row.inbound_kind.clone(),
        from_context: row.from_context.clone(),
        ..Default::default()
    }
}

fn gap(id: &str, token: String, before: u64) -> ChatMsg {
    let mut gap = history_gap::marker(ChatHistorySource::ProviderSession, id, before);
    if let Some(ChatTimelineMarker::HistoryGap { cursor, .. }) = &mut gap.timeline_marker {
        *cursor = Some(token);
    }
    gap
}

fn take_tail(rows: &mut Vec<ChatMsg>, mut budget: usize) -> Result<Vec<ChatMsg>, String> {
    let row_limit = budget;
    let mut tail = Vec::new();
    while let Some(row) = rows.last() {
        let (size, replacement) = match row_size(row, row_limit.saturating_sub(1)) {
            Some(size) => (size, None),
            None => {
                let row = oversized_row(row);
                let size = row_size(&row, row_limit.saturating_sub(1))
                    .ok_or("Chat row metadata exceeds its response budget")?;
                (size, Some(row))
            }
        };
        let Some(remaining) = budget.checked_sub(size + 1) else {
            break;
        };
        budget = remaining;
        let original = rows.pop().ok_or("Chat row disappeared")?;
        tail.push(replacement.unwrap_or(original));
    }
    tail.reverse();
    Ok(tail)
}

fn split(
    binding: Binding,
    replay: Option<Replay>,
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

    tail.insert(0, continuation_gap(binding, replay, &rows)?);
    Ok(tail)
}

struct Fingerprint(DefaultHasher);

impl Write for Fingerprint {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.0.write(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn fingerprint(rows: &[ChatMsg]) -> Result<u64, String> {
    let mut writer = Fingerprint(DefaultHasher::new());
    serde_json::to_writer(&mut writer, rows).map_err(|error| error.to_string())?;
    Ok(writer.0.finish())
}

fn replay_id(replay: &Replay) -> Result<String, String> {
    let encoded = serde_json::to_string(replay).map_err(|error| error.to_string())?;
    let mut hash = DefaultHasher::new();
    encoded.hash(&mut hash);
    Ok(format!("remote-history:{:016x}", hash.finish()))
}

fn continuation_gap(
    binding: Binding,
    replay: Option<Replay>,
    rows: &[ChatMsg],
) -> Result<ChatMsg, String> {
    if let [existing] = rows {
        if matches!(
            existing.timeline_marker,
            Some(ChatTimelineMarker::HistoryGap { .. })
        ) && row_size(existing, GAP_RESERVE).is_some()
        {
            return Ok(existing.clone());
        }
    }
    if let (Some(replay), Some(last)) = (replay, rows.last()) {
        let cut = match &replay {
            Replay::Snapshot { items: false, .. }
                if last.source_record.is_none() && last.runtime_source_item_id.is_none() =>
            {
                return Ok(unavailable_gap())
            }
            Replay::Snapshot { .. } => Cut::ThroughRow(last.id.clone()),
            Replay::History(_) => Cut::Prefix {
                count: rows.len(),
                fingerprint: fingerprint(rows)?,
            },
        };
        let id = replay_id(&replay)?;
        let cursor = serde_json::to_string(&Cursor {
            binding,
            replay,
            cut,
        })
        .map_err(|error| error.to_string())?;
        if cursor.len() <= MAX_CURSOR_BYTES {
            return Ok(gap(&id, format!("{PREFIX}{cursor}"), rows.len() as u64));
        }
    }
    Ok(unavailable_gap())
}

fn unavailable_gap() -> ChatMsg {
    ChatMsg {
        id: "remote-history-unavailable".into(),
        kind: "system".into(),
        system_subtype: Some("remote_history_unavailable".into()),
        content: "Older rows unavailable remotely.".into(),
        ..Default::default()
    }
}

pub(crate) fn snapshot(binding: Binding, mut result: ChatStartResult) -> Result<Vec<u8>, String> {
    if result.transcript.is_some() {
        return serde_json::to_vec(&result).map_err(|error| error.to_string());
    }
    if let Some(rows) = result.messages.take() {
        let items = matches!(result.offset_kind, ChatOffsetKind::Items);
        let replay = result
            .cursor
            .as_ref()
            .filter(|_| {
                !binding.scoped_visit
                    && result.offset > result.start_offset
                    && (items
                        || result.offset - result.start_offset
                            <= session_window::SNAPSHOT_WINDOW_BYTES)
            })
            .map(|cursor| Replay::Snapshot {
                cursor: cursor.clone(),
                start: result.start_offset,
                end: result.offset,
                items,
            });
        result.messages = Some(Vec::new());
        let envelope = encode(&result)?.len();
        result.messages = Some(split(binding, replay, rows, envelope)?);
    }
    encode(&result)
}

pub(super) fn history(
    binding: Binding,
    request: ChatHistoryBody,
    rows: Vec<ChatMsg>,
) -> Result<Vec<u8>, String> {
    history_with_replay(binding, Replay::History(request), rows)
}

fn history_with_replay(
    binding: Binding,
    replay: Replay,
    rows: Vec<ChatMsg>,
) -> Result<Vec<u8>, String> {
    let messages = split(
        binding,
        Some(replay),
        rows,
        encode(&HistoryPage {
            messages: Vec::new(),
        })?
        .len(),
    )?;
    encode(&HistoryPage { messages })
}

fn seek_prefix(rows: &mut Vec<ChatMsg>, cut: Cut) -> Option<()> {
    let end = match cut {
        Cut::ThroughRow(id) => rows.iter().rposition(|row| row.id == id)? + 1,
        Cut::Prefix {
            count,
            fingerprint: expected,
        } => {
            if fingerprint(rows.get(..count)?).ok()? != expected {
                return None;
            }
            count
        }
    };
    rows.truncate(end);
    Some(())
}

pub(super) fn continuation(
    svc: &ServiceContext,
    tab: &str,
    id: &str,
    before: u64,
    token: &str,
) -> Result<Vec<u8>, String> {
    let raw = token
        .strip_prefix(PREFIX)
        .filter(|raw| raw.len() <= MAX_CURSOR_BYTES)
        .ok_or("Invalid remote chat history cursor")?;
    let Cursor {
        binding,
        replay,
        cut,
    } = serde_json::from_str(raw).map_err(|_| "Invalid remote chat history cursor")?;
    let current = Binding::read(svc, tab)?;
    if binding.tab != current.tab || replay_id(&replay)? != id || before == 0 {
        return Err("Invalid remote chat history position".into());
    }
    if binding != current {
        return reset_required();
    }
    let replayed = match &replay {
        Replay::Snapshot { .. } if binding.scoped_visit => None,
        Replay::Snapshot {
            cursor,
            start,
            end,
            items: false,
        } => resume::history_window(svc, tab, cursor, *start, *end),
        Replay::Snapshot {
            cursor,
            end,
            items: true,
            ..
        } => transcript_page(svc, tab, Some(*end))
            .ok()
            .filter(|page| page.cursor.as_ref() == Some(cursor))
            .map(|page| page.messages),
        Replay::History(body) if !is_continuation(body.cursor.as_deref()) => {
            read_history_rows(svc, tab, body.clone()).ok()
        }
        Replay::History(_) => None,
    };
    let Some(mut rows) = replayed else {
        return reset_required();
    };
    if seek_prefix(&mut rows, cut).is_none() || binding != Binding::read(svc, tab)? {
        return reset_required();
    }
    let extra = (rows.len() as u64).saturating_sub(before) as usize;
    rows.drain(..extra);
    history_with_replay(binding, replay, rows)
}

fn reset_required() -> Result<Vec<u8>, String> {
    encode(&serde_json::json!({ "messages": [], "reset_required": true }))
}

#[cfg(test)]
mod tests;
