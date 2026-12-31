use super::*;
use crate::multiplexer::types::Tab;
use codeterm_types::agent::{chat_types::ChatTimelineMarker, delivery::SourceRecord};

#[derive(Clone, Debug)]
pub struct CurrentVisitBoundary {
    pub after: Option<SourceRecord>,
    pub end_offset: Option<u64>,
}

pub(super) fn previous_current_visit<'a>(
    archives: &'a [ContextEpochArchive],
    source: &Tab,
) -> Result<Option<&'a ContextEpochArchive>, String> {
    let (provider, session) = super::super::snapshot_source::effective_tab_provider_session(source)
        .ok_or("provider_switch_history_unavailable: source session is missing")?;
    Ok(archives.iter().rev().find(|archive| {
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
    }))
}

fn validated_previous(
    svc: &ServiceContext,
    source: &Tab,
) -> Result<Option<ContextEpochArchive>, String> {
    let Some(previous) = previous_current_visit(&source.context_epoch_archives, source)? else {
        return Ok(None);
    };
    let visit = previous
        .visit
        .as_ref()
        .ok_or("Current visit has no recorded boundary")?;
    let invocation = crate::service::provider_accounts::recorded_invocation(
        svc,
        &previous.provider,
        visit.account_id.as_deref(),
        visit.account_namespace.as_deref(),
    )?;
    let validated = codeterm_plugin::provider_account::with_context(invocation, || {
        validate_visit_records(svc, previous)
    })?;
    if !validated.empty
        && validated
            .visit
            .as_ref()
            .is_some_and(|visit| visit.end_at.is_none() && visit.end_offset.is_none())
    {
        return Err("Current visit has no exact recorded lower boundary".into());
    }
    if !svc.mux.read().get_tab(&source.id).is_some_and(|current| {
        crate::service::messenger::switch_handoff::same_binding(source, current)
            && current.context_epoch_archives == source.context_epoch_archives
    }) {
        return Err(
            "provider_switch_superseded: current visit changed during boundary validation".into(),
        );
    }
    Ok(Some(validated))
}

pub fn current_visit_boundary(
    svc: &ServiceContext,
    source: &Tab,
) -> Result<Option<CurrentVisitBoundary>, String> {
    Ok(validated_previous(svc, source)?.and_then(|archive| {
        archive.visit.map(|visit| CurrentVisitBoundary {
            after: visit.end_at,
            end_offset: visit.end_offset,
        })
    }))
}

pub struct CurrentVisitProjection {
    pub rows: Vec<ChatMsg>,
    pub incomplete: bool,
}

pub const UNPLACED_VISIT_ROWS: &str =
    "Current visit history has rows without exact source positions; retry history reading";

fn filter_projection(
    previous: &ContextEpochArchive,
    mut rows: Vec<ChatMsg>,
    window_start: u64,
) -> Result<CurrentVisitProjection, String> {
    let visit = previous
        .visit
        .as_ref()
        .ok_or("Current visit has no recorded boundary")?;
    let beyond = visit.end_offset.is_some_and(|end| window_start >= end)
        || matches!(visit.end_at.as_ref(), Some(SourceRecord::Jsonl { record_start, .. }) if window_start > *record_start);
    let unplaced = if !beyond
        && (visit.end_at.is_none()
            || matches!(visit.end_at.as_ref(), Some(SourceRecord::Jsonl { .. })))
    {
        rows.iter()
            .filter(|row| !matches!(row.source_record.as_ref(), Some(SourceRecord::Jsonl { .. })))
            .count()
    } else {
        0
    };
    if visit.end_at.is_none() && !beyond {
        let end = visit
            .end_offset
            .ok_or("Current visit has no exact recorded lower boundary")?;
        rows.retain(|row| matches!(row.source_record.as_ref(), Some(SourceRecord::Jsonl { record_start, .. }) if *record_start >= end));
    }
    if !beyond && matches!(visit.end_at.as_ref(), Some(SourceRecord::Jsonl { .. })) {
        rows.retain(|row| matches!(row.source_record.as_ref(), Some(SourceRecord::Jsonl { .. })));
    }
    if unplaced > 0 {
        log::warn!("[transcript] current visit omitted {unplaced} unplaceable rows in an overlapping source window");
    }
    rows = rows_after_visit_at(previous, rows, Some(window_start))?;
    rows.retain(|row| {
        !matches!(
            row.timeline_marker.as_ref(),
            Some(ChatTimelineMarker::HistoryGap { .. })
        )
    });
    Ok(CurrentVisitProjection {
        rows,
        incomplete: unplaced > 0,
    })
}

pub fn current_visit_prefix(
    svc: &ServiceContext,
    source: &Tab,
    rows: Vec<ChatMsg>,
    window_start: u64,
) -> Result<Vec<ChatMsg>, String> {
    let projection = current_visit_projection(svc, source, rows, window_start)?;
    if projection.incomplete {
        return Err(UNPLACED_VISIT_ROWS.into());
    }
    Ok(projection.rows)
}

pub fn current_visit_projection(
    svc: &ServiceContext,
    source: &Tab,
    mut rows: Vec<ChatMsg>,
    window_start: u64,
) -> Result<CurrentVisitProjection, String> {
    let Some(previous) = validated_previous(svc, source)? else {
        rows.retain(|row| {
            !matches!(
                row.timeline_marker.as_ref(),
                Some(ChatTimelineMarker::HistoryGap { .. })
            )
        });
        return Ok(CurrentVisitProjection {
            rows,
            incomplete: false,
        });
    };
    if rows.iter().any(|row| matches!(row.source_record.as_ref(), Some(SourceRecord::Jsonl { incarnation, .. }) if incarnation.is_empty())) {
        super::super::stamp_session_incarnation(
            svc, &previous.provider, &previous.cwd, &previous.session_id, &mut rows,
        )?;
    }
    filter_projection(&previous, rows, window_start)
}

#[cfg(test)]
mod tests;
