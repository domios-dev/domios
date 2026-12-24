//! Explicit boundaries for bounded transcript reads: a truncated window starts
//! with a gap row, and the gap pages older rows of its own source by offset.

use crate::agent::chat_types::{ChatHistorySource, ChatMsg, ChatTimelineMarker};
use crate::multiplexer::types::{ContextEpochArchive, ContextEpochTransport, TabBacking};
use crate::service::ServiceContext;

pub const SUBTYPE: &str = "history_gap";

mod backend_log;
pub use backend_log::{continue_below as continue_in_backend_log, page as backend_log_page};

pub(super) fn visit_key(id: &str, session: &str) -> String {
    format!("visit:{id}:{session}")
}

pub(super) fn visit_end_offset(
    svc: &ServiceContext,
    archive: &ContextEpochArchive,
) -> Result<Option<u64>, String> {
    let visit = archive
        .visit
        .as_ref()
        .ok_or("History visit has no bounds")?;
    if let Some(end) = visit.end_offset {
        return Ok(Some(end));
    }
    let Some(codeterm_types::agent::delivery::SourceRecord::Jsonl { record_start, .. }) =
        &visit.end_at
    else {
        return Ok(None);
    };
    let path = svc
        .agent_registry
        .with_provider(&archive.provider, |provider| {
            provider.session_file_path_checked(&archive.cwd, &archive.session_id)
        })
        .transpose()
        .map_err(|error| error.to_string())?
        .flatten()
        .ok_or("History visit transcript is unavailable")?;
    let record = codeterm_plugin::jsonl_window::read_records_from(&path, *record_start, 1)
        .map_err(|error| error.to_string())?;
    if record.new_offset <= *record_start {
        return Err("History visit end cursor is unavailable".into());
    }
    Ok(Some(record.new_offset))
}

pub fn marker(source: ChatHistorySource, session_id: &str, before_offset: u64) -> ChatMsg {
    ChatMsg {
        id: format!("history-gap:{session_id}:{before_offset}"),
        kind: "system".into(),
        content: "Earlier history is not loaded.".into(),
        system_subtype: Some(SUBTYPE.into()),
        timeline_marker: Some(ChatTimelineMarker::HistoryGap {
            source,
            session_id: session_id.into(),
            before_offset,
            cursor: None,
        }),
        ..Default::default()
    }
}

/// Prefix `messages` with a gap row when the window did not reach the start.
pub fn bounded(
    source: ChatHistorySource,
    session_id: &str,
    start_offset: u64,
    messages: Vec<ChatMsg>,
) -> Vec<ChatMsg> {
    if start_offset == 0 {
        return messages;
    }
    std::iter::once(marker(source, session_id, start_offset))
        .chain(messages)
        .collect()
}

enum Owner {
    Current {
        cwd: String,
    },
    Archived {
        provider: String,
        cwd: String,
        session_id: String,
    },
    Visit(ContextEpochArchive),
    CurrentVisit(ContextEpochArchive, Box<crate::multiplexer::types::Tab>),
}

fn owner(
    svc: &ServiceContext,
    tab_id: &str,
    source: ChatHistorySource,
    session_id: &str,
) -> Result<(Owner, String), String> {
    let mux = svc.mux.read();
    let tab = mux.get_tab(tab_id).ok_or("Tab not found")?;
    if let Some((id, session)) = session_id
        .strip_prefix("visit:")
        .and_then(|value| value.split_once(':'))
    {
        let current = id.strip_prefix("current-");
        let visit_id = current.unwrap_or(id);
        let mut matches = tab.context_epoch_archives.iter().filter(|archive| {
            archive.session_id == session
                && archive
                    .visit
                    .as_ref()
                    .is_some_and(|visit| visit.id == visit_id && visit.tab_id == tab_id)
        });
        let archive = matches
            .next()
            .ok_or("History visit is not part of this tab")?;
        if matches.next().is_some() {
            return Err("History visit identity is ambiguous".into());
        }
        let transport = match source {
            ChatHistorySource::ChatBackend | ChatHistorySource::BackendLog => {
                ContextEpochTransport::ChatBackend
            }
            ChatHistorySource::ProviderSession => ContextEpochTransport::AgentProvider,
        };
        if archive.transport != transport {
            return Err("History visit transport does not match".into());
        }
        if current.is_some() {
            let visit = archive
                .visit
                .as_ref()
                .ok_or("History visit has no provenance")?;
            let (effective_provider, effective_session) =
                super::snapshot_source::effective_tab_provider_session(tab)
                    .map(|(provider, session)| (Some(provider), Some(session)))
                    .unwrap_or((None, None));
            if effective_provider.as_deref() != Some(archive.provider.as_str())
                || effective_session.as_deref() != Some(session)
                || tab.cwd.as_deref().unwrap_or_default() != archive.cwd.as_str()
                || tab
                    .restorable_launch
                    .account_id
                    .as_deref()
                    .filter(|id| *id != "default")
                    != visit.account_id.as_deref()
                || tab.restorable_launch.account_namespace != visit.account_namespace
                || crate::service::agent_runtime::launch_profile::of_tab(tab)
                    != visit.launch_profile
            {
                return Err("Current history visit no longer belongs to this tab".into());
            }
            let latest = tab.context_epoch_archives.iter().rev().find(|candidate| {
                candidate.provider == archive.provider
                    && candidate.session_id == archive.session_id
                    && candidate.cwd == archive.cwd
                    && candidate.transport == archive.transport
                    && candidate.visit.as_ref().is_some_and(|other| {
                        other.account_id == visit.account_id
                            && other.tab_id == tab_id
                            && other.account_namespace == visit.account_namespace
                            && other.launch_profile == visit.launch_profile
                    })
            });
            if latest != Some(archive) {
                return Err("Current history visit boundary is stale".into());
            }
            let mut current_archive = archive.clone();
            let current_visit = current_archive.visit.as_mut().unwrap();
            current_visit.start_after = visit.end_at.clone();
            current_visit.start_digest = visit.end_digest.clone();
            return Ok((
                Owner::CurrentVisit(current_archive, Box::new(tab.clone())),
                archive.provider.clone(),
            ));
        }
        return Ok((Owner::Visit(archive.clone()), archive.provider.clone()));
    }
    if let TabBacking::ChatBackend {
        plugin_id,
        session_id: current,
    } = &tab.backing
    {
        if source == ChatHistorySource::ChatBackend && current == session_id {
            return Ok((
                Owner::Current {
                    cwd: tab.cwd.clone().unwrap_or_default(),
                },
                plugin_id.clone(),
            ));
        }
    }
    let transport = match source {
        ChatHistorySource::ChatBackend | ChatHistorySource::BackendLog => {
            ContextEpochTransport::ChatBackend
        }
        ChatHistorySource::ProviderSession => ContextEpochTransport::AgentProvider,
    };
    tab.context_epoch_archives
        .iter()
        .find(|archive| {
            archive.visit.is_none()
                && archive.session_id == session_id
                && archive.transport == transport
        })
        .map(|archive| {
            (
                Owner::Archived {
                    provider: archive.provider.clone(),
                    cwd: archive.cwd.clone(),
                    session_id: archive.session_id.clone(),
                },
                archive.provider.clone(),
            )
        })
        .ok_or_else(|| format!("Session {session_id} is not part of this tab's history"))
}

/// Rows of `session_id` ending at `before_offset`, led by a fresh gap row when
/// older rows still remain.
pub fn page(
    svc: &ServiceContext,
    tab_id: &str,
    source: ChatHistorySource,
    session_id: &str,
    before_offset: u64,
) -> Result<Vec<ChatMsg>, String> {
    let (owner, provider_id) = owner(svc, tab_id, source, session_id)?;
    let current_log =
        matches!(owner, Owner::Current { .. }) && source == ChatHistorySource::ChatBackend;
    let mut rows = page_for_owner(svc, owner, provider_id, source, session_id, before_offset)?;
    if current_log {
        let pages = svc.chatbackend_pages_history(tab_id, session_id);
        backend_log::continue_below(pages, session_id, &mut rows);
    }
    Ok(rows)
}

pub(super) fn page_archive_entry(
    svc: &ServiceContext,
    archive: &ContextEpochArchive,
    source: ChatHistorySource,
    entry: &str,
    before: u64,
) -> Result<Vec<ChatMsg>, String> {
    let owner = if archive.visit.is_some() {
        Owner::Visit(archive.clone())
    } else {
        Owner::Archived {
            provider: archive.provider.clone(),
            cwd: archive.cwd.clone(),
            session_id: archive.session_id.clone(),
        }
    };
    page_for_owner(svc, owner, archive.provider.clone(), source, entry, before)
}

fn page_for_owner(
    svc: &ServiceContext,
    owner: Owner,
    provider_id: String,
    source: ChatHistorySource,
    session_id: &str,
    before_offset: u64,
) -> Result<Vec<ChatMsg>, String> {
    if let Owner::Visit(archive) | Owner::CurrentVisit(archive, _) = &owner {
        let visit = archive
            .visit
            .as_ref()
            .ok_or("History visit has no provenance")?;
        let invocation = crate::service::provider_accounts::recorded_invocation(
            svc,
            &archive.provider,
            visit.account_id.as_deref(),
            visit.account_namespace.as_deref(),
        )?;
        return codeterm_plugin::provider_account::with_context(invocation, || {
            page_scoped(svc, owner, provider_id, source, session_id, before_offset)
        });
    }
    page_scoped(svc, owner, provider_id, source, session_id, before_offset)
}

fn page_scoped(
    svc: &ServiceContext,
    owner: Owner,
    provider_id: String,
    source: ChatHistorySource,
    session_id: &str,
    before_offset: u64,
) -> Result<Vec<ChatMsg>, String> {
    let owner = match owner {
        Owner::Visit(archive) => Owner::Visit(super::session_segments::validate_visit_records(
            svc, &archive,
        )?),
        Owner::CurrentVisit(archive, tab) => Owner::CurrentVisit(
            super::session_segments::validate_visit_records(svc, &archive)?,
            tab,
        ),
        other => other,
    };
    let native_session = match &owner {
        Owner::Archived { session_id, .. } => session_id.as_str(),
        Owner::Visit(archive) | Owner::CurrentVisit(archive, _) => archive.session_id.as_str(),
        _ => session_id,
    };
    if let Owner::Visit(archive) = &owner {
        let end =
            visit_end_offset(svc, archive)?.ok_or("History visit end cursor is unavailable")?;
        if before_offset > end {
            return Err("History cursor exceeds this visit".into());
        }
    }
    let (start_offset, mut messages) = match source {
        ChatHistorySource::ChatBackend => {
            if let Owner::Visit(archive) | Owner::CurrentVisit(archive, _) = &owner {
                let (messages, start, _) = super::runtime_stored::visit_window(
                    svc,
                    &archive.provider,
                    &archive.cwd,
                    native_session,
                    Some(before_offset),
                )?;
                (start, messages)
            } else if let Owner::Current { cwd } = &owner {
                if svc
                    .agent_registry
                    .with_provider(&provider_id, |provider| {
                        provider
                            .agent_runtime()
                            .is_some_and(|capability| capability.stored_history)
                    })
                    .unwrap_or(false)
                {
                    let (messages, start, _) = super::runtime_stored::visit_window(
                        svc,
                        &provider_id,
                        cwd,
                        native_session,
                        Some(before_offset),
                    )?;
                    (start, messages)
                } else {
                    let path =
                        super::chatbackend_history::session_path(&provider_id, native_session);
                    let window = super::chatbackend_history::read_window(
                        &path,
                        before_offset,
                        super::chatbackend_history::PAGE_BYTES,
                    )
                    .map_err(|error| error.to_string())?
                    .keep_last(super::snapshot_rows::SNAPSHOT_ROW_LIMIT);
                    (window.start_offset, window.messages)
                }
            } else {
                let path = super::chatbackend_history::session_path(&provider_id, native_session);
                let window = super::chatbackend_history::read_window(
                    &path,
                    before_offset,
                    super::chatbackend_history::PAGE_BYTES,
                )
                .map_err(|error| error.to_string())?
                .keep_last(super::snapshot_rows::SNAPSHOT_ROW_LIMIT);
                (window.start_offset, window.messages)
            }
        }
        ChatHistorySource::BackendLog => {
            return Err("Backend log history pages by cursor".into());
        }
        ChatHistorySource::ProviderSession => {
            let (provider, cwd) = match &owner {
                Owner::Archived { provider, cwd, .. } => (provider, cwd),
                Owner::Visit(archive) | Owner::CurrentVisit(archive, _) => {
                    (&archive.provider, &archive.cwd)
                }
                Owner::Current { .. } => {
                    return Err("Provider sessions page through chat backfill".into())
                }
            };
            let path = svc
                .agent_registry
                .with_provider(provider, |p| {
                    if p.uses_structured_chat() {
                        Ok(None)
                    } else {
                        p.session_file_path_checked(cwd, native_session)
                    }
                })
                .transpose()
                .map_err(|error| error.to_string())?
                .flatten()
                .ok_or("Archived session has no byte-addressed transcript")?;
            let page = super::session_window::parse_page_before(
                &svc.agent_registry,
                provider,
                &path,
                before_offset,
            )?;
            let (start, messages) =
                super::snapshot_rows::retain_tail(&page.messages, page.start_offset);
            (
                start,
                messages.into_iter().map(ChatMsg::with_segments).collect(),
            )
        }
    };
    if start_offset >= before_offset {
        return Err("No older history before this offset".into());
    }
    if let Owner::Visit(archive) | Owner::CurrentVisit(archive, _) = &owner {
        super::stamp_session_incarnation(
            svc,
            &archive.provider,
            &archive.cwd,
            native_session,
            &mut messages,
        )?;
        if let Some(codeterm_types::agent::delivery::SourceRecord::Jsonl { incarnation, .. }) =
            archive
                .visit
                .as_ref()
                .and_then(|visit| visit.end_at.as_ref())
        {
            if messages.iter().any(|row| matches!(row.source_record.as_ref(), Some(codeterm_types::agent::delivery::SourceRecord::Jsonl { incarnation: found, .. }) if found != incarnation)) {
                return Err("History visit transcript incarnation changed".into());
            }
        }
    }
    let mut has_earlier = start_offset > 0;
    if let Owner::Visit(archive) | Owner::CurrentVisit(archive, _) = &owner {
        let visit = archive
            .visit
            .as_ref()
            .ok_or("History visit has no bounds")?;
        if let Some(start) = &visit.start_after {
            match start {
                codeterm_types::agent::delivery::SourceRecord::Jsonl {
                    incarnation,
                    record_start,
                    record_row,
                } => {
                    let lower = (*record_start, *record_row);
                    messages.retain(|row| match &row.source_record {
                        Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
                            incarnation: found,
                            record_start,
                            record_row,
                        }) => found == incarnation && (*record_start, *record_row) > lower,
                        _ => false,
                    });
                    has_earlier = start_offset > *record_start;
                }
                codeterm_types::agent::delivery::SourceRecord::Structured {
                    thread_id,
                    item_id,
                } => {
                    if thread_id != native_session {
                        return Err("History visit session changed".into());
                    }
                    let prior_end = matches!(&owner, Owner::CurrentVisit(_, _))
                        .then_some(visit.end_offset)
                        .flatten();
                    if let Some(index) = messages.iter().rposition(|row| {
                        row.runtime_source_item_id.as_deref() == Some(item_id.as_str())
                            || row.source_record.as_ref() == Some(start)
                    }) {
                        messages.drain(..=index);
                        has_earlier = false;
                    } else if prior_end.is_some_and(|end| start_offset <= end) {
                        has_earlier = false;
                    } else if start_offset == 0 {
                        return Err("History visit start cursor is unavailable".into());
                    }
                }
            }
        }
    }
    let mut rows = if has_earlier {
        bounded(source, session_id, start_offset, messages)
    } else {
        messages
    };
    if let Owner::CurrentVisit(_, expected) = &owner {
        if !svc.mux.read().get_tab(&expected.id).is_some_and(|tab| {
            crate::service::messenger::switch_handoff::same_binding(expected, tab)
                && tab.context_epoch_archives == expected.context_epoch_archives
        }) {
            return Err("Current history visit changed while reading".into());
        }
    }
    if matches!(owner, Owner::Archived { .. } | Owner::Visit(_)) {
        for row in &mut rows {
            super::session_segments::scope_archived(row, session_id, native_session);
        }
    }
    Ok(rows)
}

#[cfg(test)]
mod tests;
