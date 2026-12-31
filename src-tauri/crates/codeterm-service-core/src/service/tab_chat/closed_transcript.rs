//! Reads the transcript of an agent tab that has closed, from the record of which
//! session held it. Authority belongs to the caller; nothing here wakes a runtime.

use super::{chatbackend_history, runtime_stored::StoredHistoryFailure, ChatMsg};
use crate::multiplexer::state::ClosedTranscript;
use crate::service::{agent_runtime::engine, ServiceContext};

pub struct ClosedTranscriptSnapshot {
    pub messages: Vec<ChatMsg>,
    pub count: usize,
    /// The source held older records than this read could return.
    pub truncated: bool,
}

pub fn snapshot(
    svc: &ServiceContext,
    record: &ClosedTranscript,
    since: usize,
) -> Result<ClosedTranscriptSnapshot, String> {
    if !record.provenance_captured {
        return Err("Closed transcript account provenance is unavailable".into());
    }
    let invocation = crate::service::provider_accounts::recorded_invocation(
        svc,
        &record.provider,
        record.account_id.as_deref(),
        record.account_namespace.as_deref(),
    )?;
    let (mut current, start, validated_previous) = codeterm_plugin::provider_account::with_context(
        invocation,
        || {
            let (mut rows, start) = current_rows(svc, record)?;
            if record
                .archives
                .iter()
                .any(|archive| archive.visit.is_some())
            {
                super::stamp_session_incarnation(
                    svc,
                    &record.provider,
                    &record.cwd,
                    &record.session_id,
                    &mut rows,
                )?;
            }
            let validated_previous = record
                .archives
                .iter()
                .rev()
                .find(|archive| {
                    archive.provider == record.provider
                        && archive.session_id == record.session_id
                        && archive.cwd == record.cwd
                        && archive.visit.as_ref().is_some_and(|visit| {
                            visit.tab_id == record.tab_id
                                && visit.account_id == record.account_id
                                && visit.account_namespace == record.account_namespace
                                && visit.launch_profile == record.launch_profile
                        })
                })
                .and_then(|previous| {
                    match super::session_segments::validate_visit_records(svc, previous) {
                        Ok(validated) => Some(validated),
                        Err(error) => {
                            log::warn!(
                                "[closed-history] tab={} provider={} session={} prior visit unverified: {}",
                                record.tab_id,
                                record.provider,
                                record.session_id,
                                error
                            );
                            None
                        }
                    }
                });
            Ok::<_, String>((rows, start, validated_previous))
        },
    )?;
    let mut truncated = start > 0;
    if let Some(previous) = validated_previous.as_ref() {
        match super::session_segments::rows_after_visit_at(previous, current.clone(), Some(start)) {
            Ok(sliced) => {
                if previous
                    .visit
                    .as_ref()
                    .and_then(|visit| visit.end_offset)
                    .is_some_and(|prior_end| start <= prior_end)
                {
                    truncated = false;
                }
                current = sliced;
            }
            Err(error) => {
                log::warn!(
                    "[closed-history] tab={} provider={} session={} prior visit boundary unavailable: {}",
                    record.tab_id,
                    record.provider,
                    record.session_id,
                    error
                );
            }
        }
    }
    let archives: Vec<_> = record
        .archives
        .iter()
        .filter(|archive| {
            archive.visit.is_some()
                || archive.provider != record.provider
                || archive.session_id != record.session_id
        })
        .cloned()
        .collect();
    let messages = super::session_segments::project_with_archived_provider_sessions(
        svc,
        &record.tab_id,
        &archives,
        &record.session_id,
        current,
    );
    let mut messages: Vec<_> = messages.into_iter().map(ChatMsg::with_segments).collect();
    super::host_page_edge::project_accepted_rows(&mut messages)?;
    let count = messages.len();
    Ok(ClosedTranscriptSnapshot {
        messages: messages.into_iter().skip(since).collect(),
        count,
        truncated,
    })
}

fn current_rows(
    svc: &ServiceContext,
    record: &ClosedTranscript,
) -> Result<(Vec<ChatMsg>, u64), String> {
    if record.session_id.is_empty() {
        return Ok((Vec::new(), 0));
    }
    if record.account_id.is_some()
        || record
            .archives
            .iter()
            .any(|archive| archive.visit.is_some())
    {
        if record.chat_backend {
            let (rows, start, _) = super::runtime_stored::visit_window(
                svc,
                &record.provider,
                &record.cwd,
                &record.session_id,
                None,
            )?;
            return Ok((rows, start));
        }
        return super::session_chat_window(svc, &record.provider, &record.cwd, &record.session_id);
    }
    if let Some(rows) = engine::closed_transcript_rows(&record.provider, &record.session_id)
        .map_err(|error| {
            StoredHistoryFailure::Unavailable.error(format!("Closed transcript: {error}"))
        })?
    {
        return Ok((rows, 0));
    }
    if record.chat_backend {
        let path = chatbackend_history::session_path(&record.provider, &record.session_id);
        match chatbackend_history::read_tail(&path) {
            Ok(window) => return Ok((window.messages, window.start_offset)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(
                    StoredHistoryFailure::Unavailable.error(format!("Closed transcript: {error}"))
                )
            }
        }
    }
    super::session_chat_window(svc, &record.provider, &record.cwd, &record.session_id).map_err(
        |error| {
            if StoredHistoryFailure::from_error(&error).is_some() {
                error
            } else {
                StoredHistoryFailure::Missing.error(error)
            }
        },
    )
}

/// Retention dropped these records: remove their session logs unless a live tab
/// resumed the session. The restart snapshot stays, since reopen history outlives
/// this index and a reopened tab restores from it.
pub fn forget_evicted(svc: &ServiceContext) {
    let (evicted, live) = {
        let mux = svc.mux.read();
        let evicted = mux.take_evicted_closed_transcripts();
        if evicted.is_empty() {
            return;
        }
        let live: std::collections::HashSet<String> = mux
            .all_tabs()
            .filter_map(|tab| tab.agent_session_id.clone())
            .collect();
        (evicted, live)
    };
    for record in evicted {
        if live.contains(&record.session_id) {
            continue;
        }
        for path in [
            chatbackend_history::archive_path(&record.provider, &record.session_id),
            chatbackend_history::archive_rotated_path(&record.provider, &record.session_id),
        ] {
            if let Err(error) = std::fs::remove_file(&path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    log::warn!("[closed-history] session log not removed: {error}");
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;
