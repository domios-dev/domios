use crate::{
    agent::chat_types::ChatMsg,
    multiplexer::types::{ContextEpochArchive, ContextEpochBoundary, ContextEpochTransport},
    service::ServiceContext,
};

mod archive_pages;
mod missing_cache;
mod visit_validation;
pub use archive_pages::{
    archived_history_gap, archived_history_page, initial_archived_page, ARCHIVED_VISIT_CURSOR,
};
pub(super) use visit_validation::{
    is_retained_visit, is_truncated_retained_visit, validate_visit_records,
};
pub use visit_validation::{retained_visit_identity, uses_fallback_mirror_visit};

pub(crate) struct TimelineSegment {
    pub session_id: String,
    pub boundary_before: Option<ContextEpochBoundary>,
    pub read_only: bool,
    pub messages: Vec<ChatMsg>,
}

pub(crate) fn project_timeline(segments: Vec<TimelineSegment>) -> Vec<ChatMsg> {
    let mut output = Vec::new();
    let mut previous_session_id: Option<String> = None;
    for (index, segment) in segments.into_iter().enumerate() {
        if let (Some(previous), Some(boundary)) =
            (previous_session_id.as_deref(), segment.boundary_before)
        {
            let mut message = boundary_message(previous, &segment.session_id, boundary);
            message.id.push_str(&format!(":{index}"));
            message.seq = sequence(output.len());
            output.push(message);
        }
        for mut message in segment.messages {
            if segment.read_only {
                let native_session = segment
                    .session_id
                    .strip_prefix("visit:")
                    .and_then(|rest| rest.split_once(':').map(|(_, session)| session))
                    .unwrap_or(&segment.session_id);
                scope_archived(&mut message, &segment.session_id, native_session);
            }
            message.seq = sequence(output.len());
            output.push(message);
        }
        previous_session_id = Some(segment.session_id);
    }
    output
}

pub fn archived_provider_sessions(
    svc: &ServiceContext,
    tab_id: &str,
    archives: &[ContextEpochArchive],
    current_session_id: &str,
) -> Vec<ChatMsg> {
    let mut segments = archived_segments(svc, tab_id, archives);
    if let Some(previous) = archives.last() {
        segments.push(TimelineSegment {
            session_id: current_session_id.to_owned(),
            boundary_before: Some(previous.boundary),
            read_only: false,
            messages: Vec::new(),
        });
    }
    project_timeline(segments)
}

pub fn project_with_archived_provider_sessions(
    svc: &ServiceContext,
    tab_id: &str,
    archives: &[ContextEpochArchive],
    current_session_id: &str,
    current_messages: Vec<ChatMsg>,
) -> Vec<ChatMsg> {
    let mut segments = archived_segments(svc, tab_id, archives);
    segments.push(TimelineSegment {
        session_id: current_session_id.to_owned(),
        boundary_before: archives.last().map(|archive| archive.boundary),
        read_only: false,
        messages: current_messages,
    });
    project_timeline(segments)
}

#[derive(Debug)]
pub struct IncrementalHandoff {
    pub messages: Vec<ChatMsg>,
    pub reference: serde_json::Value,
}

fn is_host_retained_handoff(svc: &ServiceContext, archive: &ContextEpochArchive) -> bool {
    archive.visit.is_none()
        && archive.transport == ContextEpochTransport::ChatBackend
        && archive.boundary == ContextEpochBoundary::ProviderHandoff
        && svc
            .agent_registry
            .with_provider(&archive.provider, |provider| provider.agent_runtime())
            .flatten()
            .is_some_and(|capability| {
                crate::service::agent_runtime::transcript::enabled(&capability)
            })
}

pub fn incremental_handoff(
    svc: &ServiceContext,
    tab_id: &str,
    archives: &[ContextEpochArchive],
    target: &ContextEpochArchive,
) -> Result<IncrementalHandoff, String> {
    let index = archives
        .iter()
        .rposition(|archive| archive == target)
        .ok_or("provider_switch_resume_unverified: visit no longer belongs to this tab")?;
    if target
        .visit
        .as_ref()
        .is_none_or(|visit| visit.tab_id != tab_id)
    {
        return Err(
            "provider_switch_history_unverified: target visit is not owned by this tab".into(),
        );
    }
    let mut result = Vec::new();
    let mut references = std::collections::VecDeque::new();
    let mut intervening = 0usize;
    let mut truncated_visits = 0usize;
    for (archive_index, archive) in archives.iter().enumerate().skip(index + 1) {
        let host_retained = is_host_retained_handoff(svc, archive);
        if !host_retained
            && archive
                .visit
                .as_ref()
                .is_none_or(|visit| visit.tab_id != tab_id)
        {
            return Err(
                "provider_switch_history_unverified: intervening visit is not owned by this tab"
                    .into(),
            );
        }
        if archive.provider == target.provider
            && archive.session_id == target.session_id
            && archive.cwd == target.cwd
            && archive.transport == target.transport
            && archive
                .visit
                .as_ref()
                .zip(target.visit.as_ref())
                .is_some_and(|(left, right)| {
                    left.account_id == right.account_id
                        && left.account_namespace == right.account_namespace
                        && left.launch_profile == right.launch_profile
                })
        {
            continue;
        }
        intervening += 1;
        let truncated = is_truncated_retained_visit(archive);
        if truncated {
            truncated_visits += 1;
        }
        let rows = archived_session_messages(svc, archive);
        if rows
            .iter()
            .any(|row| row.system_subtype.as_deref() == Some("archived_session_unavailable"))
        {
            return Err(
                "provider_switch_history_unavailable: incremental visit cannot be read".into(),
            );
        }
        let (session_id, end) = if let Some(visit) = archive.visit.as_ref() {
            let invocation = crate::service::provider_accounts::recorded_invocation(
                svc,
                &archive.provider,
                visit.account_id.as_deref(),
                visit.account_namespace.as_deref(),
            )?;
            let end = codeterm_plugin::provider_account::with_context(invocation, || {
                super::history_gap::visit_end_offset(svc, archive)
            })?;
            (
                super::history_gap::visit_key(&visit.id, &archive.session_id),
                end,
            )
        } else {
            (archive.session_id.clone(), None)
        };
        if references.len() == 16 {
            references.pop_front();
        }
        let mut entry = serde_json::json!({
            "archive_index": archive_index,
            "provider": archive.provider,
            "session_id": session_id,
            "source": match archive.transport {
                ContextEpochTransport::AgentProvider => "provider_session",
                ContextEpochTransport::ChatBackend => "chat_backend",
            },
            "before_offset": end,
        });
        if truncated {
            entry["truncated"] = serde_json::json!(true);
        }
        references.push_back(entry);
        result.extend(rows);
    }
    result.retain(|row| {
        row.system_subtype.as_deref() != Some("archived_visit_truncated")
            && row.system_subtype.as_deref() != Some("archived_visit_cutoff")
            && row.system_subtype.as_deref() != Some("archived_visit_cutoff_user")
            && row.system_subtype.as_deref() != Some("archived_visit_cutoff_answer")
            && row.from_context.as_deref()
                != Some(crate::service::provider_handoff::input::HANDOFF_CONTEXT)
            && !codeterm_wire::message_markers::parse_host_injected(&row.content).is_some_and(
                |frame| {
                    frame.attrs.get("context").is_some_and(|context| {
                        context == crate::service::provider_handoff::input::HANDOFF_CONTEXT
                    })
                },
            )
    });
    let mut reference = serde_json::json!({
        "tab_id": tab_id,
        "archive_index_after": index,
        "archive_index_through": archives.len().saturating_sub(1),
        "intervening_visits": intervening,
        "earlier_references_omitted": intervening.saturating_sub(references.len()),
        "visits": references,
    });
    if truncated_visits > 0 {
        reference["truncated_visits"] = serde_json::json!(truncated_visits);
    }
    Ok(IncrementalHandoff {
        messages: result,
        reference,
    })
}

pub fn validate_resume_visit(
    svc: &ServiceContext,
    tab_id: &str,
    archive: &ContextEpochArchive,
) -> Result<(), String> {
    let visit = archive
        .visit
        .as_ref()
        .filter(|visit| visit.tab_id == tab_id)
        .ok_or("provider_switch_resume_unverified: visit ownership is unavailable")?;
    if visit.id.is_empty() {
        return Err("provider_switch_resume_unverified: visit identity is unavailable".into());
    }
    let rows = archived_session_messages(svc, archive);
    if rows
        .iter()
        .any(|row| row.system_subtype.as_deref() == Some("archived_session_unavailable"))
    {
        return Err(
            "provider_switch_resume_unavailable: recorded session history cannot be verified"
                .into(),
        );
    }
    Ok(())
}

pub struct CurrentVisitRows {
    pub messages: Vec<ChatMsg>,
    pub visit_scoped: bool,
}

pub fn current_visit_messages(
    svc: &ServiceContext,
    archives: &[ContextEpochArchive],
    source: &crate::multiplexer::types::Tab,
    current: Vec<ChatMsg>,
) -> Result<Vec<ChatMsg>, String> {
    Ok(current_visit_rows(svc, archives, source, current)?.messages)
}

pub fn current_visit_rows(
    svc: &ServiceContext,
    archives: &[ContextEpochArchive],
    source: &crate::multiplexer::types::Tab,
    current: Vec<ChatMsg>,
) -> Result<CurrentVisitRows, String> {
    let (provider, session) = super::snapshot_source::effective_tab_provider_session(source)
        .ok_or("provider_switch_history_unavailable: source session is missing")?;
    let session = session.as_str();
    let previous = archives.iter().rev().find(|archive| {
        archive.provider == provider
            && archive.session_id == session
            && archive.cwd == source.cwd.as_deref().unwrap_or_default()
            && !is_retained_visit(archive)
            && archive.visit.as_ref().is_some_and(|visit| {
                visit.tab_id == source.id
                    && visit.account_id
                        == source
                            .restorable_launch
                            .account_id
                            .clone()
                            .filter(|id| id != "default")
                    && visit.account_namespace == source.restorable_launch.account_namespace
                    && visit.launch_profile
                        == crate::service::agent_runtime::launch_profile::of_tab(source)
            })
    });
    let Some(previous) = previous else {
        return Ok(CurrentVisitRows {
            messages: current,
            visit_scoped: false,
        });
    };
    let Some(prior_visit) = previous.visit.as_ref() else {
        return Ok(CurrentVisitRows {
            messages: current,
            visit_scoped: false,
        });
    };
    let session_key =
        super::history_gap::visit_key(&format!("current-{}", prior_visit.id), session);
    let invocation = match crate::service::provider_accounts::recorded_invocation(
        svc,
        &previous.provider,
        prior_visit.account_id.as_deref(),
        prior_visit.account_namespace.as_deref(),
    ) {
        Ok(invocation) => invocation,
        Err(error) => {
            log::warn!(
                "[tab_chat.visit] tab={} provider={} session={} prior visit account unavailable: {}",
                source.id,
                previous.provider,
                session,
                error
            );
            return Ok(CurrentVisitRows {
                messages: current,
                visit_scoped: false,
            });
        }
    };
    enum ScopedRead {
        Unverified(String),
        Loaded {
            validated: ContextEpochArchive,
            rows: Vec<ChatMsg>,
            window_start: u64,
        },
    }
    let loaded = codeterm_plugin::provider_account::with_context(
        invocation,
        || -> Result<ScopedRead, String> {
            let validated = match validate_visit_records(svc, previous) {
                Ok(validated) => validated,
                Err(error) => return Ok(ScopedRead::Unverified(error)),
            };
            let validated_visit = validated
                .visit
                .as_ref()
                .ok_or("provider_switch_history_unverified: source visit lacks provenance")?;
            let (rows, start) = match validated.transport {
                ContextEpochTransport::AgentProvider => {
                    super::session_chat_window(svc, &validated.provider, &validated.cwd, session)?
                }
                ContextEpochTransport::ChatBackend => {
                    let (rows, start, _) = super::runtime_stored::visit_window(
                        svc,
                        &validated.provider,
                        &validated.cwd,
                        session,
                        None,
                    )?;
                    (rows, start)
                }
            };
            let kind = match validated.transport {
                ContextEpochTransport::AgentProvider => {
                    crate::agent::chat_types::ChatHistorySource::ProviderSession
                }
                ContextEpochTransport::ChatBackend => {
                    crate::agent::chat_types::ChatHistorySource::ChatBackend
                }
            };
            let mut rows = rows;
            super::stamp_session_incarnation(
                svc,
                &validated.provider,
                &validated.cwd,
                session,
                &mut rows,
            )?;
            let mut live = current.clone();
            super::stamp_session_incarnation(
                svc,
                &validated.provider,
                &validated.cwd,
                session,
                &mut live,
            )?;
            for row in live {
                if row.system_subtype.as_deref() == Some(super::history_gap::SUBTYPE) {
                    continue;
                }
                if let Some(existing) = rows.iter_mut().find(|existing| existing.id == row.id) {
                    let source_record = row.source_record.or_else(|| existing.source_record.take());
                    let runtime_source_item_id = row
                        .runtime_source_item_id
                        .or_else(|| existing.runtime_source_item_id.take());
                    *existing = ChatMsg {
                        source_record,
                        runtime_source_item_id,
                        ..row
                    };
                } else {
                    rows.push(row);
                }
            }
            let gap_start = current_visit_gap_start(validated_visit, start);
            Ok(ScopedRead::Loaded {
                rows: super::history_gap::bounded(kind, &session_key, gap_start, rows),
                validated,
                window_start: start,
            })
        },
    )?;
    let (validated, merged, window_start) = match loaded {
        ScopedRead::Unverified(error) => {
            log::warn!(
                "[tab_chat.visit] tab={} provider={} session={} prior visit unverified: {}",
                source.id,
                previous.provider,
                session,
                error
            );
            return Ok(CurrentVisitRows {
                messages: current,
                visit_scoped: false,
            });
        }
        ScopedRead::Loaded {
            validated,
            rows,
            window_start,
        } => (validated, rows, window_start),
    };
    if !svc.mux.read().get_tab(&source.id).is_some_and(|tab| {
        crate::service::messenger::switch_handoff::same_binding(source, tab)
            && tab.context_epoch_archives == source.context_epoch_archives
    }) {
        return Err(
            "provider_switch_superseded: current visit changed while reading history".into(),
        );
    }
    match rows_after_visit_at(&validated, merged, Some(window_start)) {
        Ok(messages) => Ok(CurrentVisitRows {
            messages,
            visit_scoped: true,
        }),
        Err(error) => {
            log::warn!(
                "[tab_chat.visit] tab={} provider={} session={} prior visit boundary unavailable: {}",
                source.id,
                validated.provider,
                session,
                error
            );
            Ok(CurrentVisitRows {
                messages: current,
                visit_scoped: false,
            })
        }
    }
}

fn archived_segments(
    svc: &ServiceContext,
    tab_id: &str,
    archives: &[ContextEpochArchive],
) -> Vec<TimelineSegment> {
    archives
        .iter()
        .enumerate()
        .map(|(index, archive)| {
            let session_id = if let Some(visit) = &archive.visit {
                super::history_gap::visit_key(&visit.id, &archive.session_id)
            } else {
                archive.session_id.clone()
            };
            let mut messages = if archive
                .visit
                .as_ref()
                .is_some_and(|visit| visit.tab_id != tab_id)
            {
                vec![ChatMsg {
                    id: format!("foreign-visit-{}", archive.session_id),
                    kind: "system".into(),
                    content: "Archived visit ownership is unavailable.".into(),
                    system_subtype: Some("archived_session_unavailable".into()),
                    ..Default::default()
                }]
            } else {
                archived_session_messages(svc, archive)
            };
            if archive.visit.is_some() {
                for message in &mut messages {
                    if let Some(crate::agent::chat_types::ChatTimelineMarker::HistoryGap {
                        session_id: gap_session,
                        ..
                    }) = &mut message.timeline_marker
                    {
                        *gap_session = session_id.clone();
                    }
                }
            }
            TimelineSegment {
                session_id,
                boundary_before: index
                    .checked_sub(1)
                    .and_then(|previous| archives.get(previous))
                    .map(|previous| previous.boundary),
                read_only: true,
                messages,
            }
        })
        .collect()
}

pub fn archived_session_messages(
    svc: &ServiceContext,
    archive: &ContextEpochArchive,
) -> Vec<ChatMsg> {
    if let Some(visit) = &archive.visit {
        return match crate::service::provider_accounts::recorded_invocation(
            svc,
            &archive.provider,
            visit.account_id.as_deref(),
            visit.account_namespace.as_deref(),
        ) {
            Ok(invocation) => codeterm_plugin::provider_account::with_context(invocation, || {
                archived_session_messages_scoped(svc, archive)
            }),
            Err(error) => vec![ChatMsg {
                id: format!("archived-account-unavailable-{}", archive.session_id),
                kind: "system".into(),
                content: format!("Archived provider account is unavailable: {error}"),
                system_subtype: Some("archived_session_unavailable".into()),
                ..Default::default()
            }],
        };
    }
    archived_session_messages_scoped(svc, archive)
}

fn archived_session_messages_scoped(
    svc: &ServiceContext,
    archive: &ContextEpochArchive,
) -> Vec<ChatMsg> {
    if archive.empty && archive.visit.is_none() {
        return Vec::new();
    }
    let missing_cache = svc.ext_or_init(missing_cache::MissingArchiveCache::default);
    let missing_key = missing_cache::MissingKey::of(archive);
    if let Some(error) = missing_cache.lookup(&missing_key) {
        let mut rows = unavailable_archive_message(&archive.session_id, &error);
        append_cut_off_rows(&mut rows, archive);
        return rows;
    }
    let validated_archive = match validate_visit_records(svc, archive) {
        Ok(validated) => validated,
        Err(error) => {
            let mut rows = vec![ChatMsg {
                id: format!("archived-visit-unverified-{}", archive.session_id),
                kind: "system".into(),
                content: format!("Archived provider visit is unavailable: {error}"),
                system_subtype: Some("archived_session_unavailable".into()),
                ..Default::default()
            }];
            append_cut_off_rows(&mut rows, archive);
            return rows;
        }
    };
    let archive = &validated_archive;
    let result = match archive.transport {
        ContextEpochTransport::AgentProvider => {
            let bounded_end = archive
                .visit
                .as_ref()
                .and_then(|visit| visit.end_at.as_ref())
                .and_then(|record| match record {
                    codeterm_types::agent::delivery::SourceRecord::Jsonl {
                        record_start, ..
                    } => Some(*record_start),
                    _ => None,
                });
            let historical = bounded_end.map(|offset| -> Result<_, String> {
                let path = svc
                    .agent_registry
                    .with_provider(&archive.provider, |provider| {
                        provider.session_file_path_checked(&archive.cwd, &archive.session_id)
                    })
                    .transpose()
                    .map_err(|error| error.to_string())?
                    .flatten()
                    .ok_or("Archived session has no transcript path")?;
                let record = codeterm_plugin::jsonl_window::read_records_from(&path, offset, 1)
                    .map_err(|error| error.to_string())?;
                if record.new_offset <= offset {
                    return Err("Archived visit end is unavailable".into());
                }
                let page = super::session_window::parse_page_before(
                    &svc.agent_registry,
                    &archive.provider,
                    &path,
                    record.new_offset,
                )?;
                let (start, rows) =
                    super::snapshot_rows::retain_tail(&page.messages, page.start_offset);
                Ok((rows, start))
            });
            historical
                .unwrap_or_else(|| {
                    super::session_chat_window(
                        svc,
                        &archive.provider,
                        &archive.cwd,
                        &archive.session_id,
                    )
                })
                .map(|(messages, start)| {
                    super::history_gap::bounded(
                        crate::agent::chat_types::ChatHistorySource::ProviderSession,
                        &archive.session_id,
                        start,
                        messages.into_iter().map(ChatMsg::with_segments).collect(),
                    )
                })
        }
        ContextEpochTransport::ChatBackend => {
            if is_retained_visit(archive) {
                super::runtime_stored::archived_messages(svc, archive).and_then(|stored| {
                    stored.ok_or_else(|| {
                        "Recorded runtime visit transcript is unavailable".to_owned()
                    })
                })
            } else if let Some(visit) = &archive.visit {
                let end = visit
                    .end_offset
                    .ok_or_else(|| "Recorded runtime visit has no history cursor".to_owned());
                end.and_then(|end| {
                    super::runtime_stored::visit_window(
                        svc,
                        &archive.provider,
                        &archive.cwd,
                        &archive.session_id,
                        Some(end),
                    )
                })
                .map(|(messages, start, _)| {
                    super::history_gap::bounded(
                        crate::agent::chat_types::ChatHistorySource::ChatBackend,
                        &archive.session_id,
                        start,
                        messages,
                    )
                })
            } else {
                super::runtime_stored::archived_messages(svc, archive).and_then(|stored| {
                    match stored {
                        Some(messages) => Ok(messages),
                        None => svc
                            .chatbackend_registry
                            .get(&archive.provider)
                            .ok_or_else(|| "chat backend provider is unavailable".to_owned())
                            .and_then(|provider| {
                                super::chatbackend_transcript_snapshot(
                                    provider.as_ref(),
                                    &archive.session_id,
                                    0,
                                )
                            })
                            .map(|(messages, _)| messages),
                    }
                })
            }
        }
    };
    match result {
        Ok(mut messages) => {
            missing_cache.clear_warned(&missing_key);
            match (|| {
                if archive.visit.is_some() && !is_retained_visit(archive) {
                    super::stamp_session_incarnation(
                        svc,
                        &archive.provider,
                        &archive.cwd,
                        &archive.session_id,
                        &mut messages,
                    )?;
                }
                visit_messages(archive, messages)
            })() {
                Ok(mut messages) => {
                    if is_truncated_retained_visit(archive) {
                        messages.insert(0, truncated_retained_visit_message(&archive.session_id));
                    }
                    append_cut_off_rows(&mut messages, archive);
                    messages
                }
                Err(error) => {
                    let mut rows = vec![ChatMsg {
                        id: format!("archived-visit-unavailable-{}", archive.session_id),
                        kind: "system".into(),
                        content: format!("Archived provider visit is unavailable: {error}"),
                        system_subtype: Some("archived_session_unavailable".into()),
                        ..Default::default()
                    }];
                    append_cut_off_rows(&mut rows, archive);
                    rows
                }
            }
        }
        Err(error) => {
            if missing_cache.record_unavailable(svc, archive, missing_key, &error) {
                missing_cache.note_warning();
                log::warn!(
                    "[tab_chat.archive] provider={} session={} unavailable: {}",
                    archive.provider,
                    archive.session_id,
                    error
                );
            }
            let mut rows = unavailable_archive_message(&archive.session_id, &error);
            append_cut_off_rows(&mut rows, archive);
            rows
        }
    }
}

fn truncated_retained_visit_message(session_id: &str) -> ChatMsg {
    ChatMsg {
        id: format!("archived-visit-truncated-{session_id}"),
        kind: "system".into(),
        content: "Earlier messages from this session were not kept in the local archive.".into(),
        system_subtype: Some("archived_visit_truncated".into()),
        ..Default::default()
    }
}

pub(super) fn append_cut_off_rows(messages: &mut Vec<ChatMsg>, archive: &ContextEpochArchive) {
    let mut next_seq = messages
        .iter()
        .map(|row| row.seq)
        .max()
        .map_or(0, |max| max.saturating_add(1));
    if let Some(user) = archive
        .cut_off_user
        .as_deref()
        .filter(|text| !text.trim().is_empty())
    {
        messages.push(ChatMsg {
            id: format!("archived-visit-cutoff-user-{}", archive.session_id),
            seq: next_seq,
            kind: "user".into(),
            content: user.to_owned(),
            system_subtype: Some("archived_visit_cutoff_user".into()),
            ..Default::default()
        });
        next_seq = next_seq.saturating_add(1);
    }
    let Some(answer) = archive.cut_off_answer.as_deref() else {
        return;
    };
    if !answer.trim().is_empty() {
        messages.push(ChatMsg {
            id: format!("archived-visit-cutoff-answer-{}", archive.session_id),
            seq: next_seq,
            kind: "assistant".into(),
            content: answer.to_owned(),
            system_subtype: Some("archived_visit_cutoff_answer".into()),
            ..Default::default()
        });
        next_seq = next_seq.saturating_add(1);
    }
    let mut notice = cut_off_visit_message(&archive.session_id);
    notice.seq = next_seq;
    messages.push(notice);
}

fn cut_off_visit_message(session_id: &str) -> ChatMsg {
    ChatMsg {
        id: format!("archived-visit-cutoff-{session_id}"),
        kind: "system".into(),
        content: "The answer was cut off by the provider switch.".into(),
        system_subtype: Some("archived_visit_cutoff".into()),
        ..Default::default()
    }
}

fn unavailable_archive_message(session_id: &str, error: &str) -> Vec<ChatMsg> {
    vec![ChatMsg {
        id: format!("archived-session-unavailable-{session_id}"),
        kind: "system".into(),
        content: format!("Archived provider conversation is unavailable: {error}"),
        system_subtype: Some("archived_session_unavailable".into()),
        ..Default::default()
    }]
}

fn current_visit_gap_start(
    prior_visit: &crate::multiplexer::types::ProviderSessionVisit,
    window_start: u64,
) -> u64 {
    if prior_visit
        .end_offset
        .is_some_and(|prior_end| window_start <= prior_end)
    {
        return 0;
    }
    if let Some(codeterm_types::agent::delivery::SourceRecord::Jsonl { record_start, .. }) =
        prior_visit.end_at.as_ref()
    {
        if window_start <= *record_start {
            return 0;
        }
    }
    window_start
}

#[cfg(test)]
pub(super) fn rows_after_visit(
    previous: &ContextEpochArchive,
    rows: Vec<ChatMsg>,
) -> Result<Vec<ChatMsg>, String> {
    rows_after_visit_at(previous, rows, None)
}

pub(super) fn rows_after_visit_at(
    previous: &ContextEpochArchive,
    mut rows: Vec<ChatMsg>,
    window_start: Option<u64>,
) -> Result<Vec<ChatMsg>, String> {
    let Some(visit) = &previous.visit else {
        return Ok(rows);
    };
    if let Some(prior_end) = visit.end_offset {
        rows.retain(|row| {
            !matches!(
                row.timeline_marker.as_ref(),
                Some(crate::agent::chat_types::ChatTimelineMarker::HistoryGap {
                    before_offset,
                    ..
                }) if *before_offset <= prior_end
            )
        });
    }
    let Some(start_after) = &visit.end_at else {
        return Ok(rows);
    };
    if matches!(
        start_after,
        codeterm_types::agent::delivery::SourceRecord::Structured { thread_id, .. }
            if thread_id != &previous.session_id
    ) {
        return Err("visit cursor belongs to a different session".into());
    }
    if let codeterm_types::agent::delivery::SourceRecord::Jsonl {
        incarnation,
        record_start,
        record_row,
    } = start_after
    {
        let lower = (*record_start, *record_row);
        let mut result = Vec::new();
        for row in rows {
            if let Some(crate::agent::chat_types::ChatTimelineMarker::HistoryGap {
                before_offset,
                ..
            }) = &row.timeline_marker
            {
                if lower.0 < *before_offset
                    && visit
                        .end_offset
                        .is_none_or(|prior_end| *before_offset > prior_end)
                {
                    result.push(row);
                }
                continue;
            }
            match &row.source_record {
                Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
                    incarnation: found,
                    record_start,
                    record_row,
                }) => {
                    if found != incarnation {
                        return Err("visit transcript incarnation changed".into());
                    }
                    if (*record_start, *record_row) > lower {
                        result.push(row);
                    }
                }
                Some(_) | None => result.push(row),
            }
        }
        return Ok(result);
    }
    let source = |row: &ChatMsg| {
        row.source_record.clone().or_else(|| {
            row.runtime_source_item_id.as_ref().map(|item| {
                codeterm_types::agent::delivery::SourceRecord::Structured {
                    thread_id: previous.session_id.clone(),
                    item_id: item.clone(),
                }
            })
        })
    };
    let start_visible = rows
        .iter()
        .any(|row| source(row).as_ref() == Some(start_after));
    let truncated = rows.iter().any(|row| {
        matches!(
            row.timeline_marker.as_ref(),
            Some(crate::agent::chat_types::ChatTimelineMarker::HistoryGap { .. })
        )
    });
    let starts_at_or_after_prior = window_start
        .zip(visit.end_offset)
        .is_some_and(|(start, prior_end)| start >= prior_end);
    let mut started = !start_visible && (truncated || starts_at_or_after_prior);
    let mut result = Vec::new();
    for row in rows {
        let record = source(&row);
        if !started {
            if record.as_ref() == Some(start_after) {
                started = true;
            }
            continue;
        }
        if record.as_ref() == Some(start_after) {
            continue;
        }
        result.push(row);
    }
    if !started {
        return Err("visit cursor is outside the available history window".into());
    }
    Ok(result)
}

pub(super) fn visit_messages(
    archive: &ContextEpochArchive,
    rows: Vec<ChatMsg>,
) -> Result<Vec<ChatMsg>, String> {
    if is_retained_visit(archive) {
        return Ok(rows);
    }
    let Some(visit) = &archive.visit else {
        return Ok(rows);
    };
    let Some(end) = &visit.end_at else {
        return Ok(Vec::new());
    };
    for record in [visit.start_after.as_ref(), Some(end)]
        .into_iter()
        .flatten()
    {
        if matches!(record, codeterm_types::agent::delivery::SourceRecord::Structured { thread_id, .. } if thread_id != &archive.session_id)
        {
            return Err("visit cursor belongs to a different session".into());
        }
    }
    if visit.start_after.as_ref() == Some(end) {
        return Ok(Vec::new());
    }
    if let codeterm_types::agent::delivery::SourceRecord::Jsonl {
        incarnation,
        record_start,
        record_row,
    } = end
    {
        let upper = (*record_start, *record_row);
        let lower = match &visit.start_after {
            None => None,
            Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
                incarnation: prior,
                record_start,
                record_row,
            }) if prior == incarnation => Some((*record_start, *record_row)),
            Some(_) => {
                return Err("visit cursor belongs to a different transcript incarnation".into())
            }
        };
        let mut saw_end = false;
        let mut result = Vec::new();
        for row in rows {
            if let Some(crate::agent::chat_types::ChatTimelineMarker::HistoryGap {
                before_offset,
                ..
            }) = &row.timeline_marker
            {
                if lower.is_none_or(|(start, _)| start < *before_offset) {
                    result.push(row);
                }
                continue;
            }
            let Some(codeterm_types::agent::delivery::SourceRecord::Jsonl {
                incarnation: found,
                record_start,
                record_row,
            }) = &row.source_record
            else {
                continue;
            };
            if found != incarnation {
                return Err("visit transcript incarnation changed".into());
            }
            let position = (*record_start, *record_row);
            if position == upper {
                saw_end = true;
            }
            if position <= upper && lower.is_none_or(|start| position > start) {
                result.push(row);
            }
        }
        return if saw_end {
            Ok(result)
        } else {
            Err("visit end cursor is unavailable".into())
        };
    }
    let source = |row: &ChatMsg| {
        row.source_record.clone().or_else(|| {
            row.runtime_source_item_id.as_ref().map(|item| {
                codeterm_types::agent::delivery::SourceRecord::Structured {
                    thread_id: archive.session_id.clone(),
                    item_id: item.clone(),
                }
            })
        })
    };
    let start_visible = rows
        .iter()
        .any(|row| source(row).as_ref() == visit.start_after.as_ref());
    let truncated = rows.iter().any(|row| {
        matches!(
            row.timeline_marker.as_ref(),
            Some(crate::agent::chat_types::ChatTimelineMarker::HistoryGap { .. })
        )
    });
    let mut started = visit.start_after.is_none() || (!start_visible && truncated);
    let mut ended = false;
    let mut result = Vec::new();
    for row in rows {
        let record = source(&row);
        if !started {
            if record.as_ref() == visit.start_after.as_ref() {
                started = true;
            }
            continue;
        }
        if record.as_ref() == visit.start_after.as_ref() && visit.start_after.is_some() {
            continue;
        }
        if ended && record.as_ref() != Some(end) {
            break;
        }
        if record.as_ref() == Some(end) {
            ended = true;
        }
        result.push(row);
    }
    if !started || !ended {
        return Err("visit cursor is outside the available history window".into());
    }
    Ok(result)
}

pub(crate) fn retained_chat_backend_epoch(
    svc: &ServiceContext,
    archive: &ContextEpochArchive,
) -> Result<Vec<ChatMsg>, String> {
    if archive.transport != ContextEpochTransport::ChatBackend {
        return Err("Transcript epoch has a different transport".into());
    }
    let mut rows = super::runtime_stored::archived_messages(svc, archive)?
        .ok_or("No retained chat backend history for this epoch")?;
    for row in &mut rows {
        scope_archived(row, &archive.session_id, &archive.session_id);
    }
    Ok(rows)
}

/// Read-only identity of a row from an archived session, whose tools can no longer be running.
pub(crate) fn scope_archived(message: &mut ChatMsg, scope_key: &str, native_session_id: &str) {
    if message.timeline_marker.is_none()
        && message.source_session_id.is_none()
        && !native_session_id.is_empty()
    {
        message.source_session_id = Some(native_session_id.to_owned());
    }
    scope_historical_message(message, scope_key);
    message.interactive.clear();
    if message.tool_status.as_deref() == Some("running") {
        message.tool_status = Some("interrupted".into());
        message.tool_interrupted = Some(true);
    }
}

fn scope_historical_message(message: &mut ChatMsg, session_id: &str) {
    message.id = format!("provider-session:{session_id}:{}", message.id);
    for value in [
        &mut message.tool_id,
        &mut message.tool_flow_id,
        &mut message.tool_call_source_id,
        &mut message.tool_background_task_id,
    ] {
        if let Some(value) = value {
            *value = format!("provider-session:{session_id}:{value}");
        }
    }
}

fn boundary_message(
    previous_session_id: &str,
    next_session_id: &str,
    boundary: ContextEpochBoundary,
) -> ChatMsg {
    let (content, subtype) = match boundary {
        ContextEpochBoundary::ContextReset => (
            "Context cleared. The messages above stay here, but the agent no longer sees them.",
            "context_epoch_boundary",
        ),
        ContextEpochBoundary::ProviderHandoff => (
            "Provider handoff. Earlier conversation remains archived above.",
            "provider_handoff",
        ),
    };
    ChatMsg {
        id: format!("session-boundary:{previous_session_id}:{next_session_id}"),
        kind: "system".into(),
        content: content.into(),
        system_subtype: Some(subtype.into()),
        ..Default::default()
    }
}

fn sequence(index: usize) -> i64 {
    i64::try_from(index).unwrap_or(i64::MAX)
}

#[cfg(test)]
mod tests;
