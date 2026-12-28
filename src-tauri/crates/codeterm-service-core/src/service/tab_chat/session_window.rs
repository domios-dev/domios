//! Bounded initial snapshots over a session JSONL. Chat init must never read a
//! whole session file: production rollouts reach hundreds of MB and the read
//! lands on the daemon's async runtime.

use std::path::Path;
use std::sync::Arc;

use codeterm_plugin::jsonl_window::compact::page_before_excluding_encoded;

use super::results::{ChatStartKind, KnownChatWindow};
use super::resume_cursor::{plan_resume, ChatEpoch, ResumeCursor, ResumePlan};
use crate::agent::chat_types::{ChatMsg, RichMessage, SessionDelta};
use crate::agent::registry::AgentRegistry;

mod isolate;

pub fn attach_kind(
    known: &KnownChatWindow,
    epoch: &ChatEpoch,
    incarnation: &str,
    total: u64,
) -> ChatStartKind {
    if known.source_session_id != epoch.source_session_id
        || known.session_binding_nonce != epoch.session_binding_nonce
        || known.end_offset > known.file_length
        || known.file_length > total
        || total.saturating_sub(known.end_offset) >= SNAPSHOT_WINDOW_BYTES
    {
        return ChatStartKind::Snapshot;
    }
    let Ok(cursor) = ResumeCursor::decode(&known.cursor) else {
        return ChatStartKind::Snapshot;
    };
    if !matches!(&cursor, ResumeCursor::Bytes { offset, .. } if *offset == known.end_offset)
        || !matches!(
            plan_resume(
                &cursor,
                epoch,
                incarnation,
                total,
                true,
                SNAPSHOT_WINDOW_BYTES
            ),
            ResumePlan::Empty | ResumePlan::Read { .. }
        )
    {
        return ChatStartKind::Snapshot;
    }
    if total == known.file_length {
        ChatStartKind::Unchanged
    } else {
        ChatStartKind::Delta
    }
}

pub fn resume_window(
    registry: &Arc<AgentRegistry>,
    provider_id: &str,
    source: &super::registry::JsonlSource,
    path: &Path,
    epoch: &ChatEpoch,
    known: &KnownChatWindow,
) -> Option<(ChatStartKind, SessionSnapshot)> {
    resume_window_with_cap(registry, provider_id, source, path, epoch, known, true)
}

pub fn resume_window_with_cap(
    registry: &Arc<AgentRegistry>,
    provider_id: &str,
    source: &super::registry::JsonlSource,
    path: &Path,
    epoch: &ChatEpoch,
    known: &KnownChatWindow,
    cap_to_tail: bool,
) -> Option<(ChatStartKind, SessionSnapshot)> {
    let total = std::fs::metadata(path).ok()?.len();
    let incarnation =
        super::resume::capture_incarnation(source, epoch, path, known.end_offset, None)?;
    let kind = attach_kind(known, epoch, incarnation.boot_id.as_str(), total);
    if kind == ChatStartKind::Snapshot || !super::resume::boundary(path, known.end_offset).ok()? {
        return None;
    }
    if kind == ChatStartKind::Unchanged {
        log::debug!(
            "[chat_start.unchanged] session={} end={} total_bytes={}",
            epoch.source_session_id,
            known.end_offset,
            total
        );
        return Some((
            kind,
            SessionSnapshot {
                total,
                start_offset: known.end_offset,
                end_offset: known.end_offset,
                ..Default::default()
            },
        ));
    }
    let (rich, end_offset) = parse_window(registry, provider_id, path, known.end_offset, total);
    let current =
        super::resume::capture_incarnation(source, epoch, path, end_offset, Some(&incarnation))?;
    if current != incarnation {
        return None;
    }
    let all_messages = super::rich_rows_to_chat_msgs(&rich, known.end_offset);
    let (result_kind, start_offset, messages) =
        if cap_to_tail && all_messages.len() > super::snapshot_rows::SNAPSHOT_ROW_LIMIT {
            let (tail_start, tail_messages) =
                super::snapshot_rows::retain_tail(&rich, known.end_offset);
            let dropped = tail_messages.len() < all_messages.len();
            let next_kind = if dropped || tail_start > known.end_offset {
                ChatStartKind::Snapshot
            } else {
                kind
            };
            (next_kind, tail_start, tail_messages)
        } else {
            (kind, known.end_offset, all_messages)
        };
    let mut last_start = start_offset;
    let row_record_starts = messages
        .iter()
        .map(|message| {
            let start = usize::try_from(message.seq)
                .ok()
                .and_then(|index| rich.get(index))
                .and_then(|row| row.record_start)
                .map(|offset| last_start.max(offset))
                .unwrap_or(last_start);
            last_start = start;
            start
        })
        .collect();
    Some((
        result_kind,
        SessionSnapshot {
            row_record_starts,
            context_usage: rich.iter().rev().find_map(|row| row.context_usage.clone()),
            messages,
            runtime_observations: rich,
            total,
            start_offset,
            end_offset,
            bytes_read: end_offset.saturating_sub(known.end_offset),
        },
    ))
}

/// Above this the snapshot switches from "whole transcript" to a tail window.
pub const SNAPSHOT_CAP_BYTES: u64 = 1024 * 1024;
/// Size of that tail window, anchored forward to a record boundary.
pub const SNAPSHOT_WINDOW_BYTES: u64 = SNAPSHOT_CAP_BYTES;
/// Hard raw-byte ceiling for one terminal-backed page when excluding inline picture weight.
const MAX_SESSION_PAGE_RAW_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Clone, Default)]
pub struct SessionSnapshot {
    pub row_record_starts: Vec<u64>,
    pub runtime_observations: Vec<RichMessage>,
    pub context_usage: Option<codeterm_types::agent::context::TurnContext>,
    pub messages: Vec<ChatMsg>,
    /// File size at snapshot time.
    pub total: u64,
    /// Where the snapshot started reading; `0` means the full transcript.
    pub start_offset: u64,
    /// Record boundary the parse ended on; the tailer resumes here so a
    /// half-written trailing record is consumed once instead of skipped.
    pub end_offset: u64,
    pub bytes_read: u64,
}

impl SessionSnapshot {
    pub fn truncated(&self) -> bool {
        self.start_offset > 0
    }
}

pub fn snapshot_start_offset(path: &Path, total: u64) -> u64 {
    page_before_excluding_encoded(
        path,
        total,
        SNAPSHOT_WINDOW_BYTES,
        MAX_SESSION_PAGE_RAW_BYTES,
    )
    .map_or(total, |page| page.start)
}

/// Parse complete records using the remaining window as the host read budget.
pub fn parse_window(
    registry: &Arc<AgentRegistry>,
    provider_id: &str,
    path: &Path,
    from: u64,
    until: u64,
) -> (Vec<RichMessage>, u64) {
    try_parse_window(registry, provider_id, path, from, until).unwrap_or_default()
}

/// Every failure is logged where it happens: callers that fall back to an empty
/// window would otherwise hide why a transcript shows nothing. Unparseable records
/// are skipped; the window is an error only when nothing in it parsed.
pub fn try_parse_window(
    registry: &Arc<AgentRegistry>,
    provider_id: &str,
    path: &Path,
    from: u64,
    until: u64,
) -> Result<(Vec<RichMessage>, u64), String> {
    let parse = |offset: u64, budget: u64| parse_delta(registry, provider_id, path, offset, budget);
    let skipped = |start: u64, end: u64, records: usize, reason: &str| {
        log::warn!(
            "[session_window] skipped {records} unparseable record(s) provider={provider_id} path={} range={start}..{end}: {reason}",
            path.display()
        );
    };
    let mut offset = from;
    let mut parsed_any = false;
    let mut out: Vec<RichMessage> = Vec::new();
    while offset < until {
        let delta = match parse(offset, until - offset) {
            Ok(delta) => delta,
            Err(error) => match isolate::parse_around_failure(&parse, path, offset, until) {
                isolate::Isolation::Parsed(isolated) => {
                    for skip in &isolated.skipped {
                        skipped(skip.start, skip.end, skip.records, &skip.reason);
                    }
                    parsed_any = true;
                    out.extend(isolated.messages);
                    offset = isolated.end;
                    continue;
                }
                isolate::Isolation::Failed { end, records } if parsed_any && end > offset => {
                    skipped(offset, end, records, &error);
                    offset = end;
                    continue;
                }
                isolate::Isolation::Failed { .. } => {
                    log::warn!(
                        "[session_window] parse failed provider={provider_id} path={} range={offset}..{until}: {error}",
                        path.display()
                    );
                    if parsed_any {
                        break;
                    }
                    return Err(error);
                }
            },
        };
        let Some(delta) = delta else {
            break;
        };
        if delta.new_offset <= offset {
            break;
        }
        parsed_any = true;
        offset = delta.new_offset;
        out.extend(delta.messages);
    }
    Ok((out, offset))
}

fn parse_delta(
    registry: &Arc<AgentRegistry>,
    provider_id: &str,
    path: &Path,
    offset: u64,
    budget: u64,
) -> Result<Option<SessionDelta>, String> {
    registry
        .with_provider(provider_id, |p| -> Result<_, String> {
            let Some(mut delta) = super::jsonl_kernel::try_delta(p, path, offset, budget)? else {
                return Ok(None);
            };
            for m in &mut delta.messages {
                super::enrich_interactive(m, p);
            }
            Ok(Some(delta))
        })
        .ok_or_else(|| "Session provider is unavailable".to_owned())?
}

/// Soft byte limit for one complete-record history page.
pub const BACKFILL_PAGE_BYTES: u64 = 1024 * 1024;

pub struct SessionPage {
    pub messages: Vec<RichMessage>,
    pub start_offset: u64,
    /// Record boundary the read ended on; above `until` only for a record
    /// wider than the page, which the client then refuses.
    pub end_offset: u64,
}

/// Parse one complete-record page ending at or below `until`.
pub fn parse_page_before(
    registry: &Arc<AgentRegistry>,
    provider_id: &str,
    path: &Path,
    until: u64,
) -> Result<SessionPage, String> {
    let page =
        page_before_excluding_encoded(path, until, BACKFILL_PAGE_BYTES, MAX_SESSION_PAGE_RAW_BYTES)
            .map_err(|error| error.to_string())?;
    let (messages, end_offset) = parse_window(registry, provider_id, path, page.start, page.end);
    Ok(SessionPage {
        messages,
        start_offset: page.start,
        end_offset,
    })
}

/// Messages of a JSONL session read backwards page by page until `covered` accepts the
/// oldest page read, so a late window of an oversized transcript is not cut off by the
/// tail snapshot. Oldest message first.
pub fn messages_back_until(
    registry: &Arc<AgentRegistry>,
    provider_id: &str,
    path: &Path,
    covered: &dyn Fn(&[ChatMsg]) -> bool,
) -> Result<Vec<ChatMsg>, String> {
    let mut until = std::fs::metadata(path)
        .map_err(|error| error.to_string())?
        .len();
    let mut pages: Vec<Vec<ChatMsg>> = Vec::new();
    while until > 0 {
        let page = parse_page_before(registry, provider_id, path, until)?;
        let messages: Vec<ChatMsg> = page
            .messages
            .iter()
            .enumerate()
            .flat_map(|(ordinal, row)| {
                super::rich_to_chat_msgs_at(row, super::RowOrigin::at(page.start_offset, ordinal))
            })
            .collect();
        let reached = covered(&messages);
        pages.push(messages);
        if reached || page.start_offset == 0 || page.start_offset >= until {
            break;
        }
        until = page.start_offset;
    }
    Ok(pages.into_iter().rev().flatten().collect())
}

/// Bounded snapshot of a JSONL session: the whole transcript for ordinary
/// files, the trailing [`SNAPSHOT_WINDOW_BYTES`] for oversized ones.
pub fn snapshot(registry: &Arc<AgentRegistry>, provider_id: &str, path: &Path) -> SessionSnapshot {
    try_snapshot(registry, provider_id, path).unwrap_or_else(|error| {
        log::debug!(
            "[session_window] snapshot empty provider={provider_id} path={}: {error}",
            path.display()
        );
        SessionSnapshot::default()
    })
}

pub fn try_snapshot(
    registry: &Arc<AgentRegistry>,
    provider_id: &str,
    path: &Path,
) -> Result<SessionSnapshot, String> {
    let total = std::fs::metadata(path)
        .map_err(|error| error.to_string())?
        .len();
    let page = page_before_excluding_encoded(
        path,
        total,
        SNAPSHOT_WINDOW_BYTES,
        MAX_SESSION_PAGE_RAW_BYTES,
    )
    .map_err(|error| error.to_string())?;
    let (rich, end) = try_parse_window(registry, provider_id, path, page.start, page.end)?;
    let (start_offset, messages) = super::snapshot_rows::retain_tail(&rich, page.start);
    Ok(SessionSnapshot {
        row_record_starts: messages
            .iter()
            .map(|message| {
                usize::try_from(message.seq)
                    .ok()
                    .and_then(|index| rich.get(index))
                    .and_then(|row| row.record_start)
                    .unwrap_or(start_offset)
            })
            .collect(),
        runtime_observations: rich
            .iter()
            .map(|row| RichMessage {
                provider_session_id: row.provider_session_id.clone(),
                provider_observations: row.provider_observations.clone(),
                background_work: row.background_work.clone(),
                background_tool_calls: row.background_tool_calls.clone(),
                blocks: row
                    .blocks
                    .iter()
                    .filter(|block| block.data.get("tool_background_task_id").is_some())
                    .cloned()
                    .collect(),
                ..Default::default()
            })
            .collect(),
        context_usage: rich
            .iter()
            .rev()
            .find_map(|message| message.context_usage.clone()),
        messages,
        total,
        start_offset,
        end_offset: end,
        bytes_read: end.saturating_sub(page.start),
    })
}

/// Emitted once per oversized-session chat init so a slow chat has a marker in
/// the log even when the bounded read kept it under the slow-init threshold.
pub fn log_bounded_snapshot(scope: &str, provider_id: &str, snap: &SessionSnapshot) {
    if !snap.truncated() {
        return;
    }
    log::warn!(
        "[chat_start.bounded] scope={} provider={} total_bytes={} window_start={} window_end={} bytes_read={} messages={}",
        scope,
        provider_id,
        snap.total,
        snap.start_offset,
        snap.end_offset,
        snap.bytes_read,
        snap.messages.len()
    );
}

#[cfg(test)]
mod tests;
