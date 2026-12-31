use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Arc;

use super::registry::{JsonlSource, SourceIncarnation, SourceObservation};
use super::resume_cursor::{
    plan_resume, ChatEpoch, ResumeCursor, ResumePlan, ResumeResetReason, ResumeSourceKind,
};
use crate::agent::registry::AgentRegistry;
use crate::service::{ServiceContext, ServiceState};

pub const RESUME_PAGE_BYTES: u64 = 1024 * 1024;

#[allow(clippy::too_many_arguments)]
pub fn host_page(
    svc: &ServiceContext,
    tab: &str,
    provider: &str,
    session: &str,
    nonce: Option<&str>,
    path: &Path,
    anchor: Option<(&str, i64, &super::host_pty_transcript::ReadCut)>,
) -> Result<codeterm_types::host_transcript::HostTranscriptPage, String> {
    use super::{host_pty_transcript as host, tailer::SourceRange};
    use codeterm_types::host_transcript::HostTranscriptOlder;
    let source = svc.chat_registry.jsonl_source(tab);
    for attempt in 0..3 {
        let (cut, before_seq) = match anchor {
            Some((_, seq, cut)) if attempt == 0 => (cut.clone(), Some(seq)),
            Some((id, _, _)) => {
                let (cut, seq) = host::reader::boundary_cut(svc, tab, session, nonce, Some(id))
                    .ok_or("Transcript owner changed during older read")?;
                (
                    cut,
                    Some(seq.ok_or("Transcript anchor changed during older read")?),
                )
            }
            None => (host::cut(svc, tab), None),
        };
        let expected_epoch = anchor.and_then(|(_, _, cut)| cut.epoch.as_deref());
        if anchor.is_some() && cut.epoch.as_deref() != expected_epoch {
            return Err("Transcript epoch changed before its older-page read".into());
        }
        let SourceObservation::Present {
            incarnation: Some(incarnation),
            ..
        } = source.observe(session, path, None, 0)
        else {
            return Err("Transcript source is unavailable".into());
        };
        let total = std::fs::metadata(path)
            .map_err(|error| error.to_string())?
            .len();
        let before = match before_seq {
            Some(seq) if seq >= 0 => {
                let start = seq as u64 / 1024;
                if seq % 1024 == 0 {
                    start.min(total)
                } else {
                    record_end(path, start, cut.through)?
                }
            }
            Some(_) => return Err("Transcript anchor is not at a complete record boundary".into()),
            None => total,
        };
        let page = svc
            .agent_registry
            .with_provider(provider, |provider| {
                super::jsonl_kernel::pty_page(provider, path, before)
            })
            .ok_or("Transcript provider is unavailable")??;
        if !matches!(source.observe(session, path, Some(&incarnation), page.end), SourceObservation::Present {
            incarnation: Some(ref current), restart: false,
        } if *current == incarnation)
        {
            continue;
        }
        let range = SourceRange {
            start_offset: page.start,
            offset: page.end,
            incarnation: Some(incarnation),
        };
        let target = svc
            .mux
            .read()
            .get_tab(tab)
            .cloned()
            .ok_or("Transcript tab has closed")?;
        let lower = if target.context_epoch_archives.is_empty() {
            None
        } else {
            super::session_segments::current_visit_boundary(svc, &target)?
        };
        let reached_visit = lower.as_ref().is_some_and(|cut| {
            cut.end_offset.is_some_and(|end| page.start <= end)
                || matches!(&cut.after, Some(codeterm_types::agent::delivery::SourceRecord::Jsonl { record_start, .. }) if page.start <= *record_start)
        });
        let older = if page.start == 0 || reached_visit {
            HostTranscriptOlder::Complete
        } else {
            HostTranscriptOlder::Available
        };
        if let Some(epoch) = expected_epoch {
            match host::backfill_sourced_at_cut(
                svc,
                tab,
                session,
                nonce,
                epoch,
                &page.messages,
                &range,
                older,
                &cut,
                before_seq,
            ) {
                Ok(page) => return Ok(page),
                Err(error) => {
                    if host::is_canonical_call_unavailable(&error)
                        || host::cut(svc, tab).epoch != cut.epoch
                        || attempt == 2
                    {
                        return Err(error);
                    }
                    continue;
                }
            }
        }
        match host::seed_sourced(
            svc,
            tab,
            session,
            nonce,
            &page.messages,
            &range,
            older,
            &cut,
        ) {
            Ok(page) => return Ok(page),
            Err(error) => {
                let current = host::cut(svc, tab);
                if current.epoch == cut.epoch && current.first == cut.first {
                    return Err(error);
                }
            }
        }
    }
    Err("Transcript source changed during three bounded reads; attach again".into())
}

fn record_end(path: &Path, start: u64, through: u64) -> Result<u64, String> {
    use std::io::{BufRead, BufReader};
    let remaining = through
        .checked_sub(start)
        .ok_or("Transcript record lies beyond its captured source cut")?;
    let mut file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    file.seek(SeekFrom::Start(start))
        .map_err(|error| error.to_string())?;
    let mut reader = BufReader::with_capacity(
        64 * 1024,
        file.take(remaining.min(codeterm_plugin::jsonl_window::MAX_RECORD_BYTES)),
    );
    let mut end = start;
    loop {
        let bytes = reader.fill_buf().map_err(|error| error.to_string())?;
        if bytes.is_empty() {
            return Err(
                "Transcript record has no complete end within its captured source cut".into(),
            );
        }
        if let Some(newline) = bytes.iter().position(|byte| *byte == b'\n') {
            return Ok(end + newline as u64 + 1);
        }
        let count = bytes.len();
        end += count as u64;
        reader.consume(count);
    }
}

pub use codeterm_types::api_contracts::ResumeDelta;

pub use codeterm_types::api_contracts::ChatResumeResult;

pub fn encode_cursor(
    epoch: ChatEpoch,
    incarnation: &SourceIncarnation,
    offset: u64,
) -> Option<String> {
    ResumeCursor::Bytes {
        epoch,
        incarnation: incarnation.boot_id.as_str().to_owned(),
        offset,
    }
    .encode()
    .ok()
}

pub fn capture_incarnation(
    source: &JsonlSource,
    epoch: &ChatEpoch,
    path: &Path,
    offset: u64,
    held: Option<&SourceIncarnation>,
) -> Option<SourceIncarnation> {
    match source.observe(&epoch.source_session_id, path, held, offset) {
        SourceObservation::Present {
            incarnation,
            restart: false,
        } => incarnation,
        _ => None,
    }
}

pub(super) fn boundary(path: &Path, offset: u64) -> Result<bool, String> {
    if offset == 0 {
        return Ok(true);
    }
    let mut file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    file.seek(SeekFrom::Start(offset - 1))
        .map_err(|error| error.to_string())?;
    let mut last = [0];
    file.read_exact(&mut last)
        .map_err(|error| error.to_string())?;
    Ok(last == *b"\n")
}

fn reset(reason: ResumeResetReason) -> ChatResumeResult {
    ChatResumeResult::ResetRequired { reason }
}

pub fn read_page(
    registry: &Arc<AgentRegistry>,
    provider_id: &str,
    source: &JsonlSource,
    path: &Path,
    epoch: &ChatEpoch,
    cursor: &ResumeCursor,
) -> Result<ChatResumeResult, String> {
    read_page_with(source, path, epoch, cursor, |from, budget| {
        registry
            .with_provider(provider_id, |provider| {
                super::jsonl_kernel::delta(provider, path, from, budget).map(|mut delta| {
                    for message in &mut delta.messages {
                        super::enrich_interactive(message, provider);
                    }
                    delta
                })
            })
            .flatten()
    })
}

fn read_page_with(
    source: &JsonlSource,
    path: &Path,
    epoch: &ChatEpoch,
    cursor: &ResumeCursor,
    parse: impl FnOnce(u64, u64) -> Option<crate::agent::chat_types::SessionDelta>,
) -> Result<ChatResumeResult, String> {
    let ResumeCursor::Bytes { offset, .. } = cursor else {
        return Ok(ChatResumeResult::Unsupported {
            source_kind: ResumeSourceKind::Bytes,
        });
    };
    let SourceObservation::Present {
        incarnation: Some(incarnation),
        ..
    } = source.observe(&epoch.source_session_id, path, None, *offset)
    else {
        return Ok(reset(ResumeResetReason::Compacted));
    };
    let length = std::fs::metadata(path)
        .map_err(|error| error.to_string())?
        .len();
    let aligned = *offset <= length && boundary(path, *offset)?;
    let from = match plan_resume(
        cursor,
        epoch,
        incarnation.boot_id.as_str(),
        length,
        aligned,
        RESUME_PAGE_BYTES,
    ) {
        ResumePlan::Reset(reason) => return Ok(reset(reason)),
        ResumePlan::Unsupported(source_kind) => {
            return Ok(ChatResumeResult::Unsupported { source_kind })
        }
        ResumePlan::Empty => {
            return Ok(ChatResumeResult::Resumed {
                deltas: vec![],
                caught_up: true,
            })
        }
        ResumePlan::Read { from, .. } => from,
    };
    let parsed = parse(from, RESUME_PAGE_BYTES);
    let Some(parsed) = parsed else {
        return Ok(ChatResumeResult::Unsupported {
            source_kind: ResumeSourceKind::Bytes,
        });
    };
    match source.observe(
        &epoch.source_session_id,
        path,
        Some(&incarnation),
        parsed.new_offset,
    ) {
        SourceObservation::Present {
            incarnation: Some(current),
            restart: false,
        } if current == incarnation => {}
        _ => return Ok(reset(ResumeResetReason::Compacted)),
    }
    if parsed.new_offset < from {
        return Ok(reset(ResumeResetReason::InvalidCursor));
    }
    let caught_up = parsed.new_offset >= length || parsed.new_offset == from;
    if parsed.new_offset == from {
        return Ok(ChatResumeResult::Resumed {
            deltas: vec![],
            caught_up,
        });
    }
    let next_cursor = encode_cursor(epoch.clone(), &incarnation, parsed.new_offset)
        .ok_or_else(|| "Could not encode resume cursor".to_string())?;
    let mut messages = super::rich_rows_to_chat_msgs(&parsed.messages, from);
    super::stamp_record_incarnation(&mut messages, &incarnation.durable_id);
    Ok(ChatResumeResult::Resumed {
        deltas: vec![ResumeDelta {
            messages,
            start_offset: from,
            offset: parsed.new_offset,
            cursor: next_cursor,
            source_session_id: epoch.source_session_id.clone(),
            session_binding_nonce: epoch.session_binding_nonce.clone(),
        }],
        caught_up,
    })
}

#[cfg(test)]
mod tests;

pub fn resume(svc: &ServiceState, tab_id: &str, token: &str) -> Result<ChatResumeResult, String> {
    let (provider_id, cwd, epoch) = {
        let mux = svc.mux.read();
        let tab = mux.get_tab(tab_id).ok_or("Tab not found")?;
        (
            tab.agent_type.clone().unwrap_or_default(),
            tab.cwd.clone().unwrap_or_default(),
            ChatEpoch {
                source_session_id: tab.agent_session_id.clone().unwrap_or_default(),
                session_binding_nonce: tab.session_binding_nonce.clone(),
            },
        )
    };
    if crate::service::agent_runtime::requested_for_tab(svc, tab_id) {
        return Ok(ChatResumeResult::Unsupported {
            source_kind: ResumeSourceKind::Items,
        });
    }
    let (structured, path) = svc
        .agent_registry
        .with_provider(&provider_id, |provider| {
            (
                provider.uses_structured_chat(),
                provider.session_jsonl_path(&cwd, &epoch.source_session_id),
            )
        })
        .ok_or("Provider not available")?;
    if structured {
        return Ok(ChatResumeResult::Unsupported {
            source_kind: ResumeSourceKind::Revision,
        });
    }
    let cursor = match ResumeCursor::decode(token) {
        Ok(cursor) => cursor,
        Err(reason) => return Ok(reset(reason)),
    };
    let Some(path) = path else {
        return Ok(ChatResumeResult::Unsupported {
            source_kind: ResumeSourceKind::Bytes,
        });
    };
    let source = svc.chat_registry.jsonl_source(tab_id);
    let result = read_page(
        &svc.agent_registry,
        &provider_id,
        &source,
        &path,
        &epoch,
        &cursor,
    )?;
    let authority_matches = svc.mux.read().get_tab(tab_id).is_some_and(|tab| {
        tab.agent_session_id.as_deref() == Some(epoch.source_session_id.as_str())
            && tab.session_binding_nonce == epoch.session_binding_nonce
    });
    Ok(if authority_matches {
        result
    } else {
        reset(ResumeResetReason::EpochChanged)
    })
}

pub fn history_window(
    svc: &ServiceContext,
    tab_id: &str,
    token: &str,
    start: u64,
    end: u64,
) -> Option<Vec<crate::agent::chat_types::ChatMsg>> {
    let ResumeCursor::Bytes {
        epoch,
        incarnation,
        offset,
    } = ResumeCursor::decode(token).ok()?
    else {
        return None;
    };
    if offset != end || end.checked_sub(start)? > super::session_window::SNAPSHOT_WINDOW_BYTES {
        return None;
    }
    let tab = svc.mux.read().get_tab(tab_id).cloned()?;
    let owns = |tab: &crate::multiplexer::types::Tab| {
        tab.agent_session_id.as_deref() == Some(epoch.source_session_id.as_str())
            && tab.session_binding_nonce == epoch.session_binding_nonce
    };
    if !owns(&tab) {
        return None;
    }
    let provider_id = tab.agent_type.as_deref()?;
    let cwd = tab.cwd.as_deref().unwrap_or_default();
    let rows = if incarnation.contains("|t:") {
        super::runtime_stored::history_window::read(svc, &tab, &epoch, &incarnation, start, end)?
    } else {
        let path = svc
            .agent_registry
            .with_provider(provider_id, |provider| {
                (!provider.uses_structured_chat())
                    .then(|| provider.session_jsonl_path(cwd, &epoch.source_session_id))
                    .flatten()
            })
            .flatten()?;
        let source = svc.chat_registry.jsonl_source(tab_id);
        let held = capture_incarnation(&source, &epoch, &path, end, None)?;
        if held.boot_id.as_str() != incarnation.as_str()
            || !boundary(&path, start).ok()?
            || !boundary(&path, end).ok()?
        {
            return None;
        }
        let (rich, scanned) = super::session_window::try_parse_window(
            &svc.agent_registry,
            provider_id,
            &path,
            start,
            end,
        )
        .ok()?;
        if scanned != end || capture_incarnation(&source, &epoch, &path, end, Some(&held))? != held
        {
            return None;
        }
        let mut rows = super::rich_rows_to_chat_msgs(&rich, start);
        super::stamp_record_incarnation(&mut rows, &held.durable_id);
        rows
    };
    svc.mux
        .read()
        .get_tab(tab_id)
        .is_some_and(owns)
        .then_some(rows)
}
