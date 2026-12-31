use super::*;
use codeterm_types::host_transcript::{
    HostTranscriptCut, HostTranscriptPageResult, HostTranscriptTarget, HostTranscriptUnavailable,
};

fn owns(source: &Source, session: &str, nonce: Option<&str>) -> bool {
    source
        .binding
        .as_ref()
        .is_some_and(|(own, binding)| own == session && binding.as_deref() == nonce)
}

pub(crate) fn binding_changed(svc: &ServiceContext, tab: &str) {
    if svc.require_public_transcript_tab(tab).is_err() {
        return;
    }
    let mux = svc.mux.read();
    let Some(target) = mux.get_tab(tab) else {
        return;
    };
    let session = super::super::snapshot_source::effective_tab_provider_session(target)
        .map(|(_, session)| session)
        .unwrap_or_default();
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    if owner
        .as_ref()
        .is_none_or(|source| owns(source, &session, target.session_binding_nonce.as_deref()))
    {
        return;
    }
    let retired = owner.take();
    drop(owner);
    drop(mux);
    drop(retired);
    svc.ui.emit(&format!("tab-chat-msg-{tab}"), serde_json::json!({"tab_id":tab,"transcript_change":HostTranscriptChange {
        epoch: uuid::Uuid::new_v4().to_string(), revision: 1, upserts: Vec::new(), removals: Vec::new(), appends: Vec::new(),
    }}));
}

pub fn current_cut(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
) -> Option<HostTranscriptCut> {
    let mux = svc.mux.read();
    validate_binding(mux.get_tab(tab), session, nonce).ok()?;
    let slot = slot(svc, tab);
    let owner = slot.lock();
    let source = owner
        .as_ref()
        .filter(|source| owns(source, session, nonce))?;
    Some(HostTranscriptCut {
        epoch: source.epoch.clone(),
        revision: source.revision,
    })
}

pub(crate) fn invalidate_at_epoch(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    expected_epoch: &str,
) -> bool {
    let mux = svc.mux.read();
    if validate_binding(mux.get_tab(tab), session, nonce).is_err() {
        return false;
    }
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    if !owner
        .as_ref()
        .is_some_and(|source| owns(source, session, nonce) && source.epoch == expected_epoch)
    {
        return false;
    }
    let retired = owner.take();
    drop(owner);
    drop(mux);
    drop(retired);
    super::emit_epoch_replacement(svc, tab);
    true
}

pub fn read(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    known: Option<&HostTranscriptCut>,
) -> Result<Option<HostTranscriptRead>, String> {
    let mux = svc.mux.read();
    validate_binding(mux.get_tab(tab), session, nonce)?;
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    let Some(source) = owner.as_mut().filter(|source| owns(source, session, nonce)) else {
        return Ok(None);
    };
    if let Some(changes) = known
        .filter(|cut| cut.epoch == source.epoch)
        .and_then(|cut| source.changes(cut.revision))
    {
        return Ok(Some(HostTranscriptRead::Changes {
            epoch: source.epoch.clone(),
            revision: source.revision,
            changes,
        }));
    }
    let page = select(source, None)?;
    source.remember_page(&page.rows);
    Ok(Some(HostTranscriptRead::Page { page }))
}

pub fn page(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    epoch: &str,
    target: &HostTranscriptTarget,
) -> Result<HostTranscriptPageResult, String> {
    let mux = svc.mux.read();
    validate_binding(mux.get_tab(tab), session, nonce)?;
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    let Some(source) = owner
        .as_mut()
        .filter(|source| owns(source, session, nonce) && source.epoch == epoch)
    else {
        return Ok(HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged,
        });
    };
    let id = match target {
        HostTranscriptTarget::Before { id }
        | HostTranscriptTarget::After { id }
        | HostTranscriptTarget::Around { id } => id,
    };
    if !source.positions.contains_key(id) {
        return Ok(HostTranscriptPageResult::Unavailable {
            reason: if source.older == HostTranscriptOlder::Complete {
                HostTranscriptUnavailable::NotFound
            } else {
                HostTranscriptUnavailable::HistoryUnavailable
            },
        });
    }
    let page = select(source, Some(target))?;
    source.remember_page(&page.rows);
    Ok(HostTranscriptPageResult::Page { page })
}

pub fn boundary(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    id: Option<&str>,
) -> Option<(HostTranscriptCut, Option<i64>, u64)> {
    let (cut, seq) = boundary_cut(svc, tab, session, nonce, id)?;
    Some((
        HostTranscriptCut {
            epoch: cut.epoch?,
            revision: cut.revision,
        },
        seq,
        cut.through,
    ))
}

pub fn boundary_cut(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    id: Option<&str>,
) -> Option<(ReadCut, Option<i64>)> {
    let mux = svc.mux.read();
    validate_binding(mux.get_tab(tab), session, nonce).ok()?;
    let slot = slot(svc, tab);
    let owner = slot.lock();
    let source = owner
        .as_ref()
        .filter(|source| owns(source, session, nonce))?;
    let seq = match id {
        Some(id) => source
            .positions
            .get(id)
            .or_else(|| source.served.get(id))
            .copied(),
        None => source.rows.keys().next().copied(),
    };
    Some((
        ReadCut {
            epoch: Some(source.epoch.clone()),
            revision: source.revision,
            first: source.rows.keys().next().copied(),
            through: source.through,
        },
        seq,
    ))
}

pub(crate) fn file_current(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    incarnation: super::super::registry::SourceIncarnation,
) -> bool {
    let range = SourceRange {
        start_offset: 0,
        offset: 0,
        incarnation: Some(incarnation),
    };
    let Ok(identity) = file::identity(session, nonce, &range) else {
        return false;
    };
    let mux = svc.mux.read();
    if validate_binding(mux.get_tab(tab), session, nonce).is_err() {
        return false;
    }
    let slot = slot(svc, tab);
    let current = slot
        .lock()
        .as_ref()
        .is_some_and(|source| source.identity == identity && owns(source, session, nonce));
    current
}

#[allow(clippy::too_many_arguments)]
pub fn seed_rows(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    identity: &str,
    rows: Vec<ChatMsg>,
    older: HostTranscriptOlder,
    cut: &ReadCut,
) -> Result<HostTranscriptPage, String> {
    seed_rows_at(svc, tab, session, nonce, identity, rows, older, cut, None)
}

#[allow(clippy::too_many_arguments)]
pub fn seed_rows_at(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: Option<&str>,
    identity: &str,
    rows: Vec<ChatMsg>,
    older: HostTranscriptOlder,
    cut: &ReadCut,
    target: Option<(&HostTranscriptTarget, i64)>,
) -> Result<HostTranscriptPage, String> {
    if let Some((HostTranscriptTarget::Around { id }, seq)) = target {
        if !rows.iter().any(|row| row.id == *id && row.seq == seq) {
            return Err("Transcript exact page target is unavailable".into());
        }
    }
    let mux = svc.mux.read();
    validate_binding(mux.get_tab(tab), session, nonce)?;
    let slot = slot(svc, tab);
    let mut owner = slot.lock();
    validate_cut(owner.as_ref(), cut, identity)?;
    let previous = owner
        .as_ref()
        .map(|source| (source.epoch.clone(), source.revision))
        .unwrap_or_default();
    let replace = owner
        .as_ref()
        .is_none_or(|source| source.identity != identity);
    let mut fresh = replace.then(|| Source::new(identity.into(), older, true));
    let source = match fresh.as_mut() {
        Some(source) => source,
        None => owner.as_mut().ok_or("Transcript owner was removed")?,
    };
    let mut ids = std::collections::HashSet::new();
    let mut sequences = std::collections::HashSet::new();
    for row in &rows {
        if !ids.insert(&row.id)
            || !sequences.insert(row.seq)
            || source
                .rows
                .get(&row.seq)
                .is_some_and(|known| known.id != row.id && !source.positions.contains_key(&row.id))
        {
            return Err("Transcript read changed canonical row placement".into());
        }
    }
    let selection = target.map_or(served::Selection::Tail, |(target, seq)| match target {
        HostTranscriptTarget::Before { .. } => served::Selection::Before(seq),
        HostTranscriptTarget::After { .. } => served::Selection::After(seq),
        HostTranscriptTarget::Around { .. } => served::Selection::Around(seq),
    });
    let (rows, clipped, older_lost) = match source.with_coverage(older, |source| {
        source.ingest_rows(rows, true, true, false, selection)
    }) {
        Ok(rows) => rows,
        Err(error) => {
            if !replace && is_retirement_budget_error(&error) {
                let retired = owner.take();
                drop(owner);
                drop(mux);
                drop(retired);
                emit_epoch_replacement(svc, tab);
            }
            return Err(error);
        }
    };
    source.binding = Some((session.into(), nonce.map(str::to_owned)));
    if let Some(fresh) = fresh {
        *owner = Some(fresh);
    }
    let source = owner.as_mut().ok_or("Transcript owner was removed")?;
    drop(mux);
    source.emit_since(svc, tab, &previous.0, previous.1);
    let negative = rows
        .first()
        .map_or_else(|| target.is_some_and(|(_, seq)| seq < 0), |row| row.seq < 0);
    let edge = target.map_or(0, |(_, seq)| page_offset(seq, negative));
    let mut page = HostTranscriptPage {
        epoch: source.epoch.clone(),
        revision: source.revision,
        start: rows
            .first()
            .map_or(edge, |row| page_offset(row.seq, negative)),
        end: rows
            .last()
            .map_or(edge, |row| page_offset(row.seq.saturating_add(1), negative)),
        rows,
        older,
    };
    if clipped {
        page.older = HostTranscriptOlder::Available;
    } else {
        page.older = if older_lost {
            HostTranscriptOlder::Lost
        } else {
            older
        };
    }
    source.remember_page(&page.rows);
    Ok(page)
}

pub(super) fn tail_page(source: &mut Source) -> Result<HostTranscriptPage, String> {
    let page = select(source, None)?;
    source.remember_page(&page.rows);
    Ok(page)
}

fn select(
    source: &Source,
    target: Option<&HostTranscriptTarget>,
) -> Result<HostTranscriptPage, String> {
    select_from(source, source.rows.values().collect(), target)
}

fn page_offset(seq: i64, negative: bool) -> u64 {
    u64::try_from(if negative {
        seq.saturating_add(1_i64 << 40)
    } else {
        seq
    })
    .unwrap_or(0)
}

fn select_from(
    source: &Source,
    rows: Vec<&ChatMsg>,
    target: Option<&HostTranscriptTarget>,
) -> Result<HostTranscriptPage, String> {
    let anchor = target.and_then(|target| {
        let id = match target {
            HostTranscriptTarget::Before { id }
            | HostTranscriptTarget::After { id }
            | HostTranscriptTarget::Around { id } => id,
        };
        rows.iter().position(|row| row.id == *id)
    });
    let (mut start, mut end) = match target {
        None => (rows.len().saturating_sub(200), rows.len()),
        Some(HostTranscriptTarget::Before { .. }) => {
            let end = anchor.ok_or("Transcript anchor is unavailable")?;
            (end.saturating_sub(200), end)
        }
        Some(HostTranscriptTarget::After { .. }) => {
            let start = anchor.ok_or("Transcript anchor is unavailable")? + 1;
            (start, (start + 200).min(rows.len()))
        }
        Some(HostTranscriptTarget::Around { .. }) => {
            let start = anchor
                .ok_or("Transcript anchor is unavailable")?
                .saturating_sub(100);
            (start, (start + 200).min(rows.len()))
        }
    };
    if let Some(user) = rows
        .iter()
        .take(start.saturating_add(1))
        .rposition(|row| row.kind == "user" && row.input_mid_turn != Some(true))
    {
        if !matches!(target, Some(HostTranscriptTarget::After { .. }))
            && end.saturating_sub(user) <= 200
        {
            let bytes = rows[user..end].iter().try_fold(0usize, |bytes, row| {
                super::super::host_page_edge::row_bytes(row).map(|size| bytes.saturating_add(size))
            })?;
            if bytes <= 1024 * 1024 {
                start = user;
            }
        }
    }
    let selected = start < end;
    let mut bytes = rows[start..end].iter().try_fold(0usize, |bytes, row| {
        super::super::host_page_edge::row_bytes(row).map(|size| bytes.saturating_add(size))
    })?;
    while bytes > 1024 * 1024 && end.saturating_sub(start) > 1 {
        let trim_start = !matches!(target, Some(HostTranscriptTarget::After { .. }))
            && anchor.is_none_or(|anchor| {
                !matches!(target, Some(HostTranscriptTarget::Around { .. })) || start < anchor
            });
        let row = if trim_start {
            let row = rows[start];
            start += 1;
            row
        } else {
            end -= 1;
            rows[end]
        };
        bytes = bytes.saturating_sub(super::super::host_page_edge::row_bytes(row)?);
    }
    if anchor.is_some_and(|anchor| {
        matches!(target, Some(HostTranscriptTarget::Around { .. }))
            && (anchor < start || anchor >= end)
    }) {
        return Err("Transcript target exceeds its page byte bound".into());
    }
    if start == end && selected {
        return Err("Transcript row exceeds its page byte bound".into());
    }
    let edge = anchor
        .and_then(|index| rows.get(index))
        .map_or(0, |row| row.seq);
    let negative = rows.first().is_some_and(|row| row.seq < 0);
    let offset = |seq: i64| page_offset(seq, negative);
    Ok(HostTranscriptPage {
        epoch: source.epoch.clone(),
        revision: source.revision,
        start: rows.get(start).map_or(offset(edge), |row| offset(row.seq)),
        end: if start < end {
            offset(rows[end - 1].seq.saturating_add(1))
        } else {
            rows.get(start).map_or(offset(edge), |row| offset(row.seq))
        },
        older: if start > 0 {
            HostTranscriptOlder::Available
        } else {
            source.older
        },
        rows: rows[start..end].iter().map(|row| (*row).clone()).collect(),
    })
}

#[cfg(test)]
mod tests;
